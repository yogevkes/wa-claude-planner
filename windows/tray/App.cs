// WA-Claude Planner for Windows: the tray icon, the first-run setup window and "full stop", in one
// small program. It replaces the PowerShell scripts that used to do this (tray.ps1, launcher.ps1,
// stop-all.ps1): a long-running hidden PowerShell is exactly what antivirus heuristics such as
// Norton's IDP.Generic flag, while a normal Windows program with a tray icon is not.
//
// Built on the user's own PC by windows\build-tray.cmd with the C# compiler that ships with Windows
// (.NET Framework 4), so the zip from GitHub contains no ready-made .exe. Written in C# 5 for that
// compiler: no string interpolation, no ?. and no nameof.
//
//   WA-Claude-Planner.exe [--instance NAME] [--port N] [--open]   tray (and the bot) for one person
//   WA-Claude-Planner.exe --setup                                   setup window (zip copies)
//   WA-Claude-Planner.exe --stop [--instance NAME | --all] [--include-tray]
//   WA-Claude-Planner.exe --stop-all                                full stop, also after a restart
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("WA-Claude Planner")]
[assembly: AssemblyDescription("WA-Claude Planner - tray icon and setup")]
[assembly: AssemblyProduct("WA-Claude Planner")]
[assembly: AssemblyCompany("yogevkes")]
[assembly: AssemblyCopyright("MIT License")]
[assembly: AssemblyVersion("2.1.0.0")]
[assembly: AssemblyFileVersion("2.1.0.0")]

namespace WaClaudePlanner
{
    static class App
    {
        public const string Name = "WA-Claude Planner";
        public const string ExeName = "WA-Claude-Planner.exe";
        public const int DefaultPort = 3777;
        public static readonly Regex InstanceRe = new Regex("^[A-Za-z0-9_-]{1,32}$");

        public static string ExePath { get { return Application.ExecutablePath; } }

        /// <summary>The app folder: this program lives in windows\bin\ under it</summary>
        public static string Root
        {
            get { return Path.GetFullPath(Path.Combine(Path.GetDirectoryName(ExePath), "..", "..")); }
        }

        /// <summary>The installer (not the zip) leaves install.json next to package.json</summary>
        public static bool IsInstalled { get { return File.Exists(Path.Combine(Root, "install.json")); } }

        /// <summary>Where config + data live - the same rules as src\config.js</summary>
        public static string Home
        {
            get
            {
                string env = Environment.GetEnvironmentVariable("WA_CLAUDE_HOME");
                if (!string.IsNullOrEmpty(env)) return env;
                if (IsInstalled)
                    return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Name);
                return Root;
            }
        }

        public static bool IsDefault(string instance)
        {
            return string.Equals(instance, "default", StringComparison.OrdinalIgnoreCase);
        }

        public static string DataDir(string instance)
        {
            if (IsDefault(instance))
            {
                string env = Environment.GetEnvironmentVariable("WA_CLAUDE_DATA");
                if (!string.IsNullOrEmpty(env)) return env;
                return Path.Combine(Home, "data");
            }
            return Path.Combine(Home, "instances", instance, "data");
        }

        public static string LogsDir(string instance) { return Path.Combine(DataDir(instance), "logs"); }

        public static string StopFlag { get { return Path.Combine(Root, "stopped.flag"); } }

        // ---------------- Node.js ----------------

        public static string FindOnPath(string file)
        {
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in path.Split(';'))
            {
                if (dir.Trim().Length == 0) continue;
                try
                {
                    string f = Path.Combine(dir.Trim().Trim('"'), file);
                    if (File.Exists(f)) return f;
                }
                catch (ArgumentException) { }
            }
            return null;
        }

        /// <summary>The installer ships node\node.exe; otherwise Node.js on PATH or just installed</summary>
        public static string FindNode()
        {
            string bundled = Path.Combine(Root, "node", "node.exe");
            if (File.Exists(bundled)) return bundled;
            string onPath = FindOnPath("node.exe");
            if (onPath != null) return onPath;
            // installed a moment ago by the setup window: not on this process's PATH yet
            string pf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (File.Exists(pf)) return pf;
            return null;
        }

        public static int NodeMajor(string node)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(node, "-v");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                using (Process p = Process.Start(psi))
                {
                    string v = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(10000);
                    Match m = Regex.Match(v, @"^v(\d+)");
                    if (m.Success) return int.Parse(m.Groups[1].Value);
                }
            }
            catch (Exception) { }
            return 0;
        }

        public static bool NodeOk()
        {
            string n = FindNode();
            return n != null && NodeMajor(n) >= 20;
        }

        public static bool ModulesOk()
        {
            return File.Exists(Path.Combine(Root, "node_modules", "baileys", "package.json"));
        }

        /// <summary>Put Node.js on this process's PATH, so node, npm and the bot inherit it</summary>
        public static void UseNodePath()
        {
            string n = FindNode();
            if (n == null) return;
            string dir = Path.GetDirectoryName(n);
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string d in path.Split(';'))
                if (string.Equals(d.Trim(), dir, StringComparison.OrdinalIgnoreCase)) return;
            Environment.SetEnvironmentVariable("PATH", dir + ";" + path);
        }

        // ---------------- the settings server's API (127.0.0.1 only) ----------------

        /// <summary>Calls the local settings API; null when it isn't running or answers with an error</summary>
        public static Dictionary<string, object> Api(int port, string method, string path, string body, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Method = method;
                req.Proxy = null;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                if (method != "GET")
                {
                    req.ContentType = "application/json";
                    req.Headers["x-wa-planner"] = "1";
                    byte[] b = Encoding.UTF8.GetBytes(body ?? "{}");
                    req.ContentLength = b.Length;
                    using (Stream s = req.GetRequestStream()) s.Write(b, 0, b.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    object o = new JavaScriptSerializer().DeserializeObject(r.ReadToEnd());
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    return d ?? new Dictionary<string, object>();
                }
            }
            catch (Exception) { return null; }
        }

        public static bool GetBool(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is bool && (bool)v;
        }

        public static string GetString(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? v.ToString() : null;
        }

        /// <summary>Reads a JSON file (Notepad may have added a BOM); null if missing or broken</summary>
        public static Dictionary<string, object> ReadJsonFile(string file)
        {
            try
            {
                string text = File.ReadAllText(file, Encoding.UTF8).TrimStart('﻿');
                return new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
            }
            catch (Exception) { return null; }
        }

        // ---------------- small helpers ----------------

        public static DialogResult Msg(string text, MessageBoxButtons buttons, MessageBoxIcon icon)
        {
            return MessageBox.Show(text, Name, buttons, icon, MessageBoxDefaultButton.Button1,
                MessageBoxOptions.RightAlign | MessageBoxOptions.RtlReading);
        }

        public static void Msg(string text) { Msg(text, MessageBoxButtons.OK, MessageBoxIcon.Information); }

        public static void OpenUrl(string url)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(url);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception) { }
        }

        public static void OpenFolder(string dir)
        {
            try
            {
                Directory.CreateDirectory(dir);
                Process.Start("explorer.exe", "\"" + dir + "\"");
            }
            catch (Exception) { }
        }

        /// <summary>Starts another copy of this program (another person's tray, the setup window...)</summary>
        public static void StartSelf(string args)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(ExePath, args);
                psi.UseShellExecute = false;
                psi.WorkingDirectory = Root;
                Process.Start(psi);
            }
            catch (Exception) { }
        }

        public static string Quote(string s) { return "\"" + s + "\""; }

        // ---------------- entry point ----------------

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string instance = "default";
            int port = DefaultPort;
            bool open = false, setup = false, stop = false, stopAll = false, all = false, includeTray = false, elevated = false;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i].ToLowerInvariant();
                if ((a == "--instance" || a == "-instance") && i + 1 < args.Length) instance = args[++i].Trim();
                else if ((a == "--port" || a == "-port") && i + 1 < args.Length) int.TryParse(args[++i], out port);
                else if (a == "--open" || a == "-open") open = true;
                else if (a == "--setup") setup = true;
                else if (a == "--stop") stop = true;
                else if (a == "--stop-all") stopAll = true;
                else if (a == "--all") all = true;
                else if (a == "--include-tray") includeTray = true;
                else if (a == "--elevated") elevated = true;
            }
            if (!InstanceRe.IsMatch(instance))
            {
                Msg("Invalid instance name \"" + instance + "\"", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            if (!File.Exists(Path.Combine(Root, "src", "index.js")))
            {
                Msg("התוכנה צריכה להישאר בתיקייה windows\\bin שבתוך תיקיית WA-Claude Planner.\n\n" + Root,
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            if (stopAll) return Stopper.FullStop(elevated);
            if (stop) return Stopper.Stop(instance, all, includeTray);
            if (setup) return SetupForm.Run();
            // a zip copy started for the first time: the setup window installs what's missing first
            if (open && !IsInstalled && (!ModulesOk() || !NodeOk())) return SetupForm.Run();
            return TrayApp.Run(instance, port, open);
        }
    }
}
