// The tray icon: a remote control for the bot. The bot itself runs under node.exe
// (src\supervisor.js keeps it running and restarts it after a crash), so it keeps working even if an
// antivirus blocks this program. If nothing is running, the tray starts the supervisor; if the bot
// is already running (e.g. the "start even when nobody is signed in" task), it only controls it.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace WaClaudePlanner
{
    class TrayApp : ApplicationContext
    {
        public static int Run(string instance, int port, bool open)
        {
            // A full stop leaves stopped.flag: launches from Windows startup stay off until the user
            // starts the app explicitly (Start menu / start-bot.bat pass --open, which clears it)
            if (open) { try { File.Delete(App.StopFlag); } catch (Exception) { } }
            else if (File.Exists(App.StopFlag)) return 0;

            // One tray per person. A second launch (e.g. from the Start menu) just opens the settings page.
            // The name is the one tray.ps1 used, so an old PowerShell tray counts too.
            Mutex mutex = new Mutex(false, "Local\\WA-Claude-Planner-Tray-" + instance);
            if (!TryTake(mutex, 0))
            {
                if (!open) return 0;
                if (WaitForApi(port, 10)) { App.OpenUrl("http://127.0.0.1:" + port); return 0; }
                // another tray holds the lock but nothing answers: usually a tray of an older copy
                // (another folder, or files that were replaced). Offer to replace it.
                DialogResult ans = App.Msg("WA-Claude Planner כבר פתוח, אבל הוא לא מגיב.\n\nלסגור את העותק הישן ולהפעיל מחדש?",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (ans != DialogResult.Yes) return 0;
                Stopper.Stop(instance, false, true);
                if (!TryTake(mutex, 8000))
                {
                    App.Msg("לא הצלחתי לסגור את העותק הישן. מפעילים מחדש את המחשב ומנסים שוב.",
                        MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return 1;
                }
            }
            try
            {
                if (!App.IsInstalled) Shortcuts.MigrateLegacy();
                App.UseNodePath();
                Application.Run(new TrayApp(instance, port, open));
            }
            finally
            {
                try { mutex.ReleaseMutex(); } catch (Exception) { }
            }
            return 0;
        }

        static bool TryTake(Mutex m, int timeoutMs)
        {
            try { return m.WaitOne(timeoutMs); }
            catch (AbandonedMutexException) { return true; }   // its owner was closed: now it's ours
        }

        static bool WaitForApi(int port, int seconds)
        {
            for (int i = 0; i < seconds * 2; i++)
            {
                if (App.Api(port, "GET", "/api/status", null, 2000) != null) return true;
                Thread.Sleep(500);
            }
            return false;
        }

        // ---------------------------------------------------------------------------------------

        readonly string instance;
        readonly int port;
        readonly string baseUrl;
        readonly string title;
        readonly NotifyIcon icon;
        readonly ToolStripMenuItem miOpen, miPause, miQuit;
        readonly System.Windows.Forms.Timer timer;
        System.Windows.Forms.Timer openTimer;
        int openTries;

        bool owned;                 // we started the bot's supervisor
        bool quitting;
        bool warnedNoStart;
        Dictionary<string, object> status;
        int downTicks;
        bool wasComplete;
        int badTicks;

        TrayApp(string instance, int port, bool open)
        {
            this.instance = instance;
            this.port = port;
            baseUrl = "http://127.0.0.1:" + port;
            // another person on this PC (added on the settings page): their name on the icon
            title = App.IsDefault(instance) ? App.Name : App.Name + " (" + instance + ")";

            icon = new NotifyIcon();
            string ico = Path.Combine(App.Root, "assets", "icon.ico");
            try { icon.Icon = File.Exists(ico) ? new Icon(ico) : Icon.ExtractAssociatedIcon(App.ExePath); }
            catch (Exception) { icon.Icon = SystemIcons.Application; }
            icon.Text = title;

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.RightToLeft = RightToLeft.Yes;
            miOpen = Add(menu, "פתח את WA-Claude Planner", delegate { OpenUi(); });
            miOpen.Font = new Font(miOpen.Font, FontStyle.Bold);
            miPause = Add(menu, "השהה", delegate { TogglePause(); });
            menu.Items.Add(new ToolStripSeparator());
            Add(menu, "תיקיית הנתונים והלוגים", delegate { OpenData(); });
            // a copy from the GitHub zip (not the installer): shortcuts and start-at-sign-in are set in the setup window
            if (!App.IsInstalled) Add(menu, "קיצורי דרך והפעלה אוטומטית", delegate { App.StartSelf("--setup"); });
            Add(menu, "הפעלה מחדש", delegate { App.Api(port, "POST", "/api/restart", "{}", 8000); });
            Add(menu, "עצירה מלאה (גם אחרי הפעלה מחדש של המחשב)", delegate { FullStop(); });
            menu.Items.Add(new ToolStripSeparator());
            miQuit = Add(menu, "יציאה", delegate { Quit(); });
            menu.Opening += delegate
            {
                miPause.Enabled = status != null;
                miPause.Text = status != null && App.GetBool(status, "paused") ? "המשך" : "השהה";
                miQuit.Text = owned ? "יציאה (עצירת הבוט)" : "סגירת הסמל (הבוט ממשיך לרוץ)";
            };
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += delegate { OpenUi(); };
            icon.BalloonTipClicked += delegate { OpenUi(); };
            icon.Visible = true;

            StartApp();
            if (App.IsDefault(instance)) StartOtherPeople();

            if (open)
            {
                // give the server a moment to come up, then open the settings page
                openTimer = new System.Windows.Forms.Timer();
                openTimer.Interval = 500;
                openTimer.Tick += delegate
                {
                    openTries++;
                    if (App.Api(port, "GET", "/api/status", null, 1500) != null || openTries >= 20)
                    {
                        openTimer.Stop();
                        OpenUi();
                    }
                };
                openTimer.Start();
            }

            UpdateStatus();
            timer = new System.Windows.Forms.Timer();
            timer.Interval = 5000;
            timer.Tick += delegate { Watchdog(); };
            timer.Start();
        }

        static ToolStripMenuItem Add(ContextMenuStrip menu, string text, EventHandler onClick)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.Click += onClick;
            menu.Items.Add(item);
            return item;
        }

        void OpenUi() { App.OpenUrl(baseUrl); }

        void OpenData()
        {
            string dir = App.GetString(status, "dataDir");
            App.OpenFolder(string.IsNullOrEmpty(dir) ? App.LogsDir(instance) : dir);
        }

        void TogglePause()
        {
            if (status == null) return;
            App.Api(port, "POST", "/api/pause", App.GetBool(status, "paused") ? "{\"paused\":false}" : "{\"paused\":true}", 8000);
            UpdateStatus();
        }

        // ---------------- the bot process ----------------

        /// <summary>Starts src\supervisor.js under node.exe, hidden; it runs the bot and restarts it after a crash</summary>
        void StartApp()
        {
            if (File.Exists(App.StopFlag)) return;
            if (App.Api(port, "GET", "/api/status", null, 3000) != null) return;
            string node = App.FindNode() ?? "node.exe";
            ProcessStartInfo psi = new ProcessStartInfo(node, "src\\supervisor.js --instance " + instance);
            psi.WorkingDirectory = App.Root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            if (port != App.DefaultPort) psi.EnvironmentVariables["WA_CLAUDE_PORT"] = port.ToString();
            try
            {
                using (Process.Start(psi)) { }
                owned = true;   // a second supervisor of the same person exits at once, so starting it again is harmless
            }
            catch (Exception e)
            {
                icon.ShowBalloonTip(10000, App.Name, "לא הצלחתי להפעיל את הבוט: " + e.Message, ToolTipIcon.Error);
            }
        }

        /// <summary>Other people on this PC (added on the settings page) start together with the main user, each with their own icon</summary>
        void StartOtherPeople()
        {
            string dir = Path.Combine(App.Home, "instances");
            if (!Directory.Exists(dir)) return;
            foreach (string d in Directory.GetDirectories(dir))
            {
                string name = Path.GetFileName(d);
                if (!App.InstanceRe.IsMatch(name)) continue;
                Dictionary<string, object> cfg = App.ReadJsonFile(Path.Combine(d, "config.json"));
                int p = 0;
                object v;
                if (cfg != null && cfg.TryGetValue("uiPort", out v) && v != null) int.TryParse(v.ToString(), out p);
                // ones added by an older version have no fixed port and are skipped
                if (p > 0) App.StartSelf("--instance " + name + " --port " + p);
            }
        }

        void UpdateStatus()
        {
            Dictionary<string, object> st = App.Api(port, "GET", "/api/status", null, 3000);
            status = st;
            if (st == null) { SetTip(title + " - לא פעיל"); return; }
            // another computer / folder runs the bot for this WhatsApp account: this copy is off on purpose
            object owner, by;
            Dictionary<string, object> o = st.TryGetValue("owner", out owner) ? owner as Dictionary<string, object> : null;
            if (o != null && o.TryGetValue("retired", out by) && by != null)
            {
                SetTip(title + " - פועל במחשב אחר");
                wasComplete = false;
                badTicks = 0;
                return;
            }
            bool complete = App.GetBool(st, "setupComplete");
            string text = !complete ? "צריך להשלים הגדרה" : App.GetBool(st, "paused") ? "מושהה" : "פעיל";
            SetTip(title + " - " + text);
            // warn once when a working setup stays broken for ~30s (not on every short reconnect)
            if (complete) { wasComplete = true; badTicks = 0; }
            else if (wasComplete)
            {
                badTicks++;
                if (badTicks == 6)
                    icon.ShowBalloonTip(10000, App.Name, "משהו בחיבורים נותק והבוט לא עובד. לחץ כאן כדי לסדר.", ToolTipIcon.Warning);
            }
        }

        void SetTip(string tip)
        {
            icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        void Watchdog()
        {
            if (quitting) return;
            // full stop from somewhere else (stop-bot.bat, another icon): this icon goes too
            if (File.Exists(App.StopFlag)) { quitting = true; Exit(); return; }
            UpdateStatus();
            if (status != null) { downTicks = 0; return; }
            downTicks++;
            // every ~20s while nothing answers: start the supervisor (it does nothing if one already runs)
            if (downTicks % 4 == 0) StartApp();
            if (downTicks == 12 && !warnedNoStart)
            {
                warnedNoStart = true;
                icon.ShowBalloonTip(15000, App.Name,
                    "הבוט לא עולה. הפרטים בקובץ console.log בתיקיית הלוגים (בתפריט של הסמל).", ToolTipIcon.Error);
            }
        }

        // ---------------- leaving ----------------

        void FullStop()
        {
            DialogResult ans = App.Msg("לעצור את הבוט לגמרי?\nהוא לא יופעל אוטומטית, גם אחרי הפעלה מחדש של המחשב, עד שתפעיל אותו שוב מתפריט התחל.",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (ans != DialogResult.Yes) return;
            quitting = true;
            App.StartSelf("--stop-all");
            Exit();
        }

        void Quit()
        {
            quitting = true;
            // the bot exits normally, so its supervisor ends too
            if (owned) App.Api(port, "POST", "/api/shutdown", "{}", 8000);
            Exit();
        }

        void Exit()
        {
            timer.Stop();
            if (openTimer != null) openTimer.Stop();
            icon.Visible = false;
            icon.Dispose();
            ExitThread();
        }
    }
}
