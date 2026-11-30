// First-run setup window for a copy downloaded as a zip from GitHub: installs Node.js if it's
// missing (with winget, Windows' own package manager), installs the app's components (npm ci) and
// adds Start-menu shortcuts. Then the settings wizard in the browser does the rest.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace WaClaudePlanner
{
    class SetupForm : Form
    {
        public static int Run()
        {
            string root = App.Root.TrimEnd('\\') + "\\";
            string temp = Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\') + "\\";
            if (root.StartsWith(temp, StringComparison.OrdinalIgnoreCase))
            {
                App.Msg("נראה שהתוכנה הופעלה מתוך קובץ ה-zip, בלי לחלץ אותו.\n\nקודם מחלצים: קליק ימני על קובץ ה-zip ← חלץ הכל (Extract All).\nאחר כך מפעילים את start-bot.bat מהתיקייה שחולצה.",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
            string downloads = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads") + "\\";
            if (root.StartsWith(downloads, StringComparison.OrdinalIgnoreCase) && !File.Exists(Shortcuts.MenuLnk))
            {
                DialogResult ans = App.Msg("התיקייה של התוכנה נמצאת בתיקיית ההורדות:\n" + App.Root +
                    "\n\nקיצורי הדרך וההפעלה האוטומטית יצביעו על המיקום הזה, אז עדיף להעביר אותה קודם למקום קבוע (למשל C:\\wa-claude) ולהפעיל שוב את start-bot.bat משם.\n\nלהמשיך בכל זאת מהמיקום הנוכחי?",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (ans != DialogResult.Yes)
                {
                    try { Process.Start("explorer.exe", "/select,\"" + App.Root + "\""); } catch (Exception) { }
                    return 0;
                }
            }
            Application.Run(new SetupForm());
            return 0;
        }

        // ---------------------------------------------------------------------------------------

        readonly string logFile;
        readonly object logLock = new object();
        readonly Label[] stepLabels;
        readonly string[] stepTexts = { "Node.js (סביבת ההרצה של התוכנה)", "רכיבי התוכנה", "קיצורי דרך בתפריט התחל" };
        readonly CheckBox chkAuto;
        readonly ProgressBar progress;
        readonly Label status;
        readonly Button btnGo, btnCancel, btnLog;
        readonly BackgroundWorker worker;
        int current;
        bool busy;

        SetupForm()
        {
            string logDir = Path.Combine(App.Root, "data", "logs");
            Directory.CreateDirectory(logDir);
            logFile = Path.Combine(logDir, "setup.log");
            Log("setup started in " + App.Root);

            Text = App.Name + " - התקנה";
            ClientSize = new Size(500, 380);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            RightToLeft = RightToLeft.Yes;
            RightToLeftLayout = true;
            Font = new Font("Segoe UI", 10);
            try { Icon = Icon.ExtractAssociatedIcon(App.ExePath); } catch (Exception) { }

            NewLabel("התקנה ראשונה של WA-Claude Planner", 16, 28, true);
            NewLabel("שלושה שלבים קצרים במחשב הזה. בסוף ייפתח בדפדפן אשף ההגדרה, שבו מחברים את Claude, את Google Calendar ואת WhatsApp.", 50, 44, false);

            stepLabels = new Label[stepTexts.Length];
            for (int i = 0; i < stepTexts.Length; i++) stepLabels[i] = NewLabel("○  " + stepTexts[i], 108 + i * 30, 24, false);
            if (App.NodeOk()) SetStep(0, "✓");
            if (App.ModulesOk()) SetStep(1, "✓");

            chkAuto = new CheckBox();
            chkAuto.Text = "להפעיל את הבוט אוטומטית כשנכנסים ל-Windows";
            chkAuto.Location = new Point(20, 206);
            chkAuto.Size = new Size(460, 26);
            // first run: on by default; later (tray menu > shortcuts and autostart): the current choice
            chkAuto.Checked = !File.Exists(Shortcuts.MenuLnk) || File.Exists(Shortcuts.StartupLnk);
            Controls.Add(chkAuto);

            progress = new ProgressBar();
            progress.Location = new Point(20, 246);
            progress.Size = new Size(460, 16);
            progress.Style = ProgressBarStyle.Marquee;
            progress.MarqueeAnimationSpeed = 30;
            progress.Visible = false;
            Controls.Add(progress);

            status = NewLabel("", 270, 48, false);

            btnGo = NewButton(App.NodeOk() && App.ModulesOk() ? "שמירה" : "התקנה", 20, 120);
            btnGo.Click += delegate { Start(); };
            AcceptButton = btnGo;
            btnCancel = NewButton("ביטול", 150, 100);
            btnCancel.Click += delegate { Close(); };
            btnLog = NewButton("פתיחת הלוג", 360, 120);
            btnLog.Visible = false;
            btnLog.Click += delegate { try { Process.Start("notepad.exe", App.Quote(logFile)); } catch (Exception) { } };

            FormClosing += delegate(object s, FormClosingEventArgs e) { if (busy) e.Cancel = true; };

            worker = new BackgroundWorker();
            worker.WorkerReportsProgress = true;
            worker.DoWork += DoWork;
            worker.ProgressChanged += delegate(object s, ProgressChangedEventArgs e) { OnProgress(e.ProgressPercentage, e.UserState as string); };
            worker.RunWorkerCompleted += delegate(object s, RunWorkerCompletedEventArgs e) { OnDone(e.Error != null ? "משהו השתבש: " + e.Error.Message : e.Result as string); };
        }

        Label NewLabel(string text, int y, int h, bool bold)
        {
            Label l = new Label();
            l.Text = text;
            l.Location = new Point(20, y);
            l.Size = new Size(460, h);
            if (bold) l.Font = new Font("Segoe UI", 12, FontStyle.Bold);
            Controls.Add(l);
            return l;
        }

        Button NewButton(string text, int x, int w)
        {
            Button b = new Button();
            b.Text = text;
            b.Location = new Point(x, 330);
            b.Size = new Size(w, 34);
            Controls.Add(b);
            return b;
        }

        void SetStep(int i, string mark)
        {
            if (mark == "…") current = i;
            stepLabels[i].Text = mark + "  " + stepTexts[i];
        }

        void Log(string text)
        {
            lock (logLock)
            {
                try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("s") + "] " + text + Environment.NewLine, Encoding.UTF8); }
                catch (Exception) { }
            }
        }

        void Start()
        {
            busy = true;
            btnGo.Enabled = false;
            btnCancel.Enabled = false;
            chkAuto.Enabled = false;
            btnLog.Visible = false;
            progress.Visible = true;
            worker.RunWorkerAsync(chkAuto.Checked);
        }

        // ---------------- the work (background thread) ----------------
        // ReportProgress codes: 0..2 = step started, 10+i = step done, 100 = status text only

        void Report(int code, string text) { worker.ReportProgress(code, text); }

        void DoWork(object sender, DoWorkEventArgs e)
        {
            bool autostart = (bool)e.Argument;

            Report(0, null);
            if (!InstallNode())
            {
                e.Result = "FAIL0|לא הצלחתי להתקין את Node.js אוטומטית. פתחתי את האתר הרשמי (nodejs.org): מורידים ומתקינים את גרסת ה-LTS, ואז לוחצים \"לנסות שוב\".";
                return;
            }
            Report(10, null);

            Report(1, null);
            if (!InstallModules())
            {
                e.Result = "FAIL1|התקנת רכיבי התוכנה נכשלה. בודקים את החיבור לאינטרנט ולוחצים \"לנסות שוב\". הפרטים בלוג.";
                return;
            }
            Report(11, null);

            Report(2, null);
            Report(100, "מוסיף קיצורי דרך...");
            Shortcuts.Apply(autostart);
            Report(12, null);
            e.Result = "OK";
        }

        bool InstallNode()
        {
            if (App.NodeOk()) return true;
            string winget = App.FindOnPath("winget.exe");
            if (winget == null)
            {
                string alias = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WindowsApps", "winget.exe");
                if (File.Exists(alias)) winget = alias;
            }
            if (winget != null)
            {
                Report(100, "מתקין את Node.js. אם Windows מבקש אישור, לוחצים \"כן\".");
                RunLogged(winget, "install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements");
                if (App.NodeOk()) return true;
                // an older Node.js was already installed: upgrade it
                RunLogged(winget, "upgrade --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements");
                if (App.NodeOk()) return true;
            }
            // no winget (or it failed): the user installs it from the official site
            Log("Node.js was not installed automatically; opening nodejs.org");
            App.OpenUrl("https://nodejs.org/en/download");
            return false;
        }

        bool InstallModules()
        {
            if (App.ModulesOk()) return true;
            Report(100, "מתקין את רכיבי התוכנה. זה לוקח דקה או שתיים...");
            App.UseNodePath();
            string npm = Path.Combine(Path.GetDirectoryName(App.FindNode()), "npm.cmd");
            string cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            RunLogged(cmd, "/d /s /c \"" + App.Quote(npm) + " ci --omit=dev --no-fund --no-audit\"");
            return App.ModulesOk();
        }

        /// <summary>Runs a command with no window, its output appended to setup.log</summary>
        int RunLogged(string exe, string args)
        {
            Log("> " + exe + " " + args);
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WorkingDirectory = App.Root;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = new Process())
                {
                    p.StartInfo = psi;
                    DataReceivedEventHandler h = delegate(object s, DataReceivedEventArgs d)
                    {
                        if (d.Data != null && d.Data.Trim().Length > 0) lock (logLock) { try { File.AppendAllText(logFile, d.Data + Environment.NewLine, Encoding.UTF8); } catch (Exception) { } }
                    };
                    p.OutputDataReceived += h;
                    p.ErrorDataReceived += h;
                    p.Start();
                    p.BeginOutputReadLine();
                    p.BeginErrorReadLine();
                    p.WaitForExit();
                    Log("exit code " + p.ExitCode);
                    return p.ExitCode;
                }
            }
            catch (Exception ex)
            {
                Log("could not run it: " + ex.Message);
                return -1;
            }
        }

        // ---------------- back on the window's thread ----------------

        void OnProgress(int code, string text)
        {
            if (code < 10) SetStep(code, "…");
            else if (code < 100) SetStep(code - 10, "✓");
            else { status.Text = text; Log(text); }
        }

        void OnDone(string result)
        {
            if (result == "OK")
            {
                status.Text = "מוכן! פותח את אשף ההגדרה בדפדפן...";
                Log(status.Text);
                App.StartSelf("--open");
                busy = false;
                Timer closer = new Timer();
                closer.Interval = 2500;
                closer.Tick += delegate { closer.Stop(); Close(); };
                closer.Start();
                return;
            }
            int step = current;
            string text = result ?? "משהו השתבש.";
            if (text.StartsWith("FAIL"))
            {
                step = text[4] - '0';
                text = text.Substring(6);
            }
            Log(text);
            busy = false;
            SetStep(step, "✗");
            progress.Visible = false;
            status.Text = text;
            btnLog.Visible = true;
            btnGo.Text = "לנסות שוב";
            btnGo.Enabled = true;
            btnCancel.Enabled = true;
            chkAuto.Enabled = true;
        }
    }
}
