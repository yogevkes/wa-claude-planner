// Stopping the bot: one person (--stop, used by the settings page and the installer) or everything
// with "full stop" (--stop-all), which also keeps it off after a restart of the computer. Full stop
// asks the bots to shut down normally; it closes processes only if one doesn't answer.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Management;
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
            if (Regex.IsMatch(cl, @"run-forever\.cmd|src\\supervisor\.js", RegexOptions.IgnoreCase)) return Kind.Runner;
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
            catch (Win32Exception) { }                    // access denied (e.g. started by the boot task)
            catch (InvalidOperationException) { }
        }

        /// <summary>Stops one person's bot (or everyone's): the tray first (it restarts the bot), then the restart loop / supervisor, then node</summary>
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

        /// <summary>Settings ports of everyone on this PC: the main user + the people added on the settings page</summary>
        static List<int> AllPorts()
        {
            List<int> ports = new List<int>();
            ports.Add(App.DefaultPort);
            List<string> configs = new List<string>();
            configs.Add(Path.Combine(App.Home, "config.json"));
            string dir = Path.Combine(App.Home, "instances");
            if (Directory.Exists(dir))
                foreach (string d in Directory.GetDirectories(dir)) configs.Add(Path.Combine(d, "config.json"));
            foreach (string file in configs)
            {
                Dictionary<string, object> c = App.ReadJsonFile(file);
                object v;
                int p;
                if (c != null && c.TryGetValue("uiPort", out v) && v != null && int.TryParse(v.ToString(), out p) && p > 0 && !ports.Contains(p)) ports.Add(p);
            }
            return ports;
        }

        static bool AnyUp(List<int> ports)
        {
            foreach (int p in ports) if (App.Api(p, "GET", "/api/status", null, 1500) != null) return true;
            return false;
        }

        /// <summary>Full stop: every person, and it stays stopped after a restart of the computer</summary>
        public static int FullStop()
        {
            // 1. remember the choice first: the supervisors, restart loops and tray icons see stopped.flag and end
            try { File.WriteAllText(App.StopFlag, "stopped " + DateTime.Now.ToString("s"), Encoding.ASCII); }
            catch (Exception) { }
            // 2. the "start even without signing in" tasks
            EndTasks();
            // 3. ask every bot to shut down normally
            List<int> ports = AllPorts();
            foreach (int p in ports) App.Api(p, "POST", "/api/shutdown", "{}", 8000);
            bool up = true;
            for (int i = 0; i < 15 && up; i++)
            {
                up = AnyUp(ports);
                if (up) Thread.Sleep(1000);
            }
            // 4. one that doesn't answer: close it
            if (up)
            {
                Stop("default", true, true);
                Thread.Sleep(2000);
                up = AnyUp(ports);
            }
            if (!up)
                App.Msg("הבוט נעצר לגמרי.\nהוא לא יופעל אוטומטית, גם אחרי הפעלה מחדש של המחשב.\n\nכדי להפעיל אותו שוב: תפריט התחל ← WA-Claude Planner\n(או start-bot.bat בתיקיית התוכנה).");
            else
                App.Msg("חלק מהבוט עדיין פועל.\n\nהוא לא יופעל שוב אחרי הפעלה מחדש של המחשב, אז אפשר פשוט להפעיל מחדש את המחשב.",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return up ? 1 : 0;
        }
    }
}
