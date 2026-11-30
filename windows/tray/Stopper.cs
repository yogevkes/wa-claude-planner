// Stopping the bot: one person (--stop, used by the settings page and the installer) or everything
// with "full stop" (--stop-all), which also keeps it off after a restart of the computer.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace WaClaudePlanner
{
    static class Stopper
    {
        class Proc
        {
            public int Id;
            public string Name;
            public string CommandLine;
        }

        enum Kind { None, Tray, Runner, Bot }

        static bool needAdmin;

        static List<Proc> Processes()
        {
            List<Proc> list = new List<Proc>();
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("SELECT ProcessId, Name, CommandLine FROM Win32_Process"))
                using (ManagementObjectCollection all = s.Get())
                {
                    foreach (ManagementBaseObject o in all)
                    {
                        Proc p = new Proc();
                        p.Id = Convert.ToInt32(o["ProcessId"]);
                        p.Name = (o["Name"] as string) ?? "";
                        p.CommandLine = (o["CommandLine"] as string) ?? "";
                        list.Add(p);
                        o.Dispose();
                    }
                }
            }
            catch (Exception) { }
            return list;
        }

        static Kind KindOf(Proc p)
        {
            if (p.Id == Process.GetCurrentProcess().Id) return Kind.None;
            string cl = p.CommandLine;
            if (string.Equals(p.Name, App.ExeName, StringComparison.OrdinalIgnoreCase))
            {
                // another copy of this program that is stopping something or showing the setup window
                if (Regex.IsMatch(cl, "--(stop|setup)", RegexOptions.IgnoreCase)) return Kind.None;
                return Kind.Tray;
            }
            // trays of older versions
            if (Regex.IsMatch(cl, @"tray\.ps1", RegexOptions.IgnoreCase)) return Kind.Tray;
            if (Regex.IsMatch(cl, @"run-forever\.cmd", RegexOptions.IgnoreCase)) return Kind.Runner;
            if (Regex.IsMatch(cl, @"src\\index\.js", RegexOptions.IgnoreCase)) return Kind.Bot;
            return Kind.None;
        }

        static string InstanceOf(Proc p)
        {
            Match m = Regex.Match(p.CommandLine, "-{1,2}instance\\s+\"?([A-Za-z0-9_-]+)", RegexOptions.IgnoreCase);
            if (m.Success) return m.Groups[1].Value;
            m = Regex.Match(p.CommandLine, "run-forever\\.cmd[\"']?\\s+[\"']?([A-Za-z0-9_-]+)", RegexOptions.IgnoreCase);
            if (m.Success) return m.Groups[1].Value;
            return "default";
        }

        static void Kill(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    p.Kill();
                    p.WaitForExit(5000);
                }
            }
            catch (ArgumentException) { }                 // already gone
            catch (Win32Exception) { needAdmin = true; }  // access denied (e.g. started by the boot task)
            catch (InvalidOperationException) { }
        }

        /// <summary>Stops one person's bot (or everyone's): the tray first (it restarts the bot), then the restart loop, then node</summary>
        public static int Stop(string instance, bool all, bool includeTray)
        {
            List<Proc> procs = Processes();
            Kind[] order = includeTray ? new Kind[] { Kind.Tray, Kind.Runner, Kind.Bot } : new Kind[] { Kind.Runner, Kind.Bot };
            foreach (Kind k in order)
            {
                foreach (Proc p in procs)
                {
                    if (KindOf(p) != k) continue;
                    if (all || string.Equals(InstanceOf(p), instance, StringComparison.OrdinalIgnoreCase)) Kill(p.Id);
                }
            }
            return 0;
        }

        static void Run(string exe, string args)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    p.StandardOutput.ReadToEnd();
                    p.StandardError.ReadToEnd();
                    p.WaitForExit(30000);
                }
            }
            catch (Exception) { }
        }

        static string Capture(string exe, string args)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                using (Process p = Process.Start(psi))
                {
                    string s = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(30000);
                    return s;
                }
            }
            catch (Exception) { return ""; }
        }

        /// <summary>The autostart tasks (they restart the bot after a crash)</summary>
        static void EndTasks()
        {
            string schtasks = Path.Combine(Environment.SystemDirectory, "schtasks.exe");
            foreach (string line in Capture(schtasks, "/query /fo csv /nh").Split('\n'))
            {
                Match m = Regex.Match(line, "^\"(\\\\?WA-Claude-Planner[A-Za-z0-9_-]*)\"");
                if (m.Success) Run(schtasks, "/end /tn \"" + m.Groups[1].Value.TrimStart('\\') + "\"");
            }
        }

        /// <summary>A bot whose command line can't be read without admin still shows up on the settings port</summary>
        static List<int> PortOwners()
        {
            List<int> pids = new List<int>();
            string netstat = Path.Combine(Environment.SystemDirectory, "NETSTAT.EXE");
            foreach (string line in Capture(netstat, "-ano -p TCP").Split('\n'))
            {
                string[] f = line.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                // TCP  127.0.0.1:3777  0.0.0.0:0  LISTENING  1234   (the state word may be translated)
                if (f.Length < 5 || !f[1].EndsWith(":" + App.DefaultPort) || f[2] != "0.0.0.0:0") continue;
                int pid;
                if (!int.TryParse(f[f.Length - 1], out pid)) continue;
                try
                {
                    using (Process p = Process.GetProcessById(pid))
                        if (string.Equals(p.ProcessName, "node", StringComparison.OrdinalIgnoreCase)) pids.Add(pid);
                }
                catch (Exception) { }
            }
            return pids;
        }

        static int Leftovers()
        {
            int n = 0;
            foreach (Proc p in Processes()) if (KindOf(p) != Kind.None) n++;
            return n + PortOwners().Count;
        }

        static bool IsAdmin()
        {
            try { return new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator); }
            catch (Exception) { return false; }
        }

        /// <summary>Full stop: every person, and it stays stopped after a restart of the computer</summary>
        public static int FullStop(bool elevated)
        {
            needAdmin = false;
            // 1. remember the choice first, so nothing that restarts in the meantime (or after a reboot) comes back
            try { File.WriteAllText(App.StopFlag, "stopped " + DateTime.Now.ToString("s"), Encoding.ASCII); }
            catch (Exception) { needAdmin = true; }
            // 2. the autostart tasks, 3. trays, restart loops and bots
            EndTasks();
            Stop("default", true, true);
            foreach (int pid in PortOwners()) Kill(pid);

            Thread.Sleep(2000);
            int left = Leftovers();

            if ((left > 0 || needAdmin) && !elevated && !IsAdmin())
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(App.ExePath, "--stop-all --elevated");
                    psi.UseShellExecute = true;
                    psi.Verb = "runas";
                    psi.WorkingDirectory = App.Root;
                    Process.Start(psi);
                    return 0;
                }
                catch (Win32Exception)
                {
                    // the permission prompt was declined
                    if (left > 0)
                    {
                        App.Msg("חלק מהבוט עדיין פועל, כי לא אושרו הרשאות מנהל.\n\nהוא לא יופעל שוב אחרי הפעלה מחדש של המחשב, אז אפשר פשוט להפעיל מחדש את המחשב.",
                            MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        return 1;
                    }
                }
            }

            if (left == 0)
                App.Msg("הבוט נעצר לגמרי.\nהוא לא יופעל אוטומטית, גם אחרי הפעלה מחדש של המחשב.\n\nכדי להפעיל אותו שוב: תפריט התחל ← WA-Claude Planner\n(או start-bot.bat בתיקיית התוכנה).");
            else
                App.Msg("חלק מהבוט עדיין פועל.\n\nהוא לא יופעל שוב אחרי הפעלה מחדש של המחשב, אז אפשר פשוט להפעיל מחדש את המחשב.",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return left == 0 ? 0 : 1;
        }
    }
}
