// Start-menu shortcuts and start-at-sign-in for a copy from the GitHub zip (the installer makes its own).
// They start this program directly - no hidden PowerShell.
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

namespace WaClaudePlanner
{
    static class Shortcuts
    {
        static string Programs { get { return Environment.GetFolderPath(Environment.SpecialFolder.Programs); } }

        public static string MenuLnk { get { return Path.Combine(Programs, App.Name + ".lnk"); } }
        public static string StopLnk { get { return Path.Combine(Programs, "עצירה מלאה של " + App.Name + ".lnk"); } }
        public static string StartupLnk
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), App.Name + ".lnk"); }
        }

        static object Call(object target, string member, BindingFlags flags, params object[] args)
        {
            return target.GetType().InvokeMember(member, flags, null, target, args);
        }

        static object Shell()
        {
            return Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        }

        public static void Create(string path, string args)
        {
            object shell = Shell();
            try
            {
                object lnk = Call(shell, "CreateShortcut", BindingFlags.InvokeMethod, path);
                Call(lnk, "TargetPath", BindingFlags.SetProperty, App.ExePath);
                Call(lnk, "Arguments", BindingFlags.SetProperty, args);
                Call(lnk, "WorkingDirectory", BindingFlags.SetProperty, App.Root);
                Call(lnk, "IconLocation", BindingFlags.SetProperty, App.ExePath + ",0");
                Call(lnk, "Description", BindingFlags.SetProperty, App.Name);
                Call(lnk, "Save", BindingFlags.InvokeMethod);
                Marshal.ReleaseComObject(lnk);
            }
            finally { Marshal.ReleaseComObject(shell); }
        }

        /// <summary>Target + arguments of an existing shortcut, or "" if it can't be read</summary>
        static string Describe(string path)
        {
            if (!File.Exists(path)) return "";
            object shell = Shell();
            try
            {
                object lnk = Call(shell, "CreateShortcut", BindingFlags.InvokeMethod, path);
                string s = Call(lnk, "TargetPath", BindingFlags.GetProperty) + " " + Call(lnk, "Arguments", BindingFlags.GetProperty);
                Marshal.ReleaseComObject(lnk);
                return s;
            }
            catch (Exception) { return ""; }
            finally { Marshal.ReleaseComObject(shell); }
        }

        public static void Apply(bool autostart)
        {
            Create(MenuLnk, "--open");
            Create(StopLnk, "--stop-all");
            if (autostart) Create(StartupLnk, "");
            else if (File.Exists(StartupLnk)) File.Delete(StartupLnk);
        }

        /// <summary>
        /// Shortcuts made by an older version start PowerShell scripts (tray.ps1, stop-all.ps1) that no
        /// longer exist: point them at this program, keeping the start-at-sign-in choice.
        /// </summary>
        public static void MigrateLegacy()
        {
            try
            {
                bool legacy = false;
                foreach (string lnk in new string[] { MenuLnk, StopLnk, StartupLnk })
                    if (Describe(lnk).IndexOf(".ps1", StringComparison.OrdinalIgnoreCase) >= 0) legacy = true;
                if (legacy) Apply(File.Exists(StartupLnk));
            }
            catch (Exception) { }
        }
    }
}
