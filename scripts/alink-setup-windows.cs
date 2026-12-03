using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Alink")]
[assembly: AssemblyDescription("Alink per-user offline installer and local WebUI launcher")]

internal static class AlinkWindows
{
    private const string Payload = "Alink.OfflinePayload.zip";
    private static readonly string SystemDir = Environment.SystemDirectory;
    private static readonly string PowerShell = Path.Combine(SystemDir, @"WindowsPowerShell\v1.0\powershell.exe");

    private sealed class Options
    {
        internal string Destination = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Alink", "app");
        internal string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".alink");
        internal bool InstallOnly;
        internal bool NoBrowser;
    }

    [STAThread]
    private static int Main(string[] args)
    {
        using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream(Payload))
        {
            bool setup = payload != null;
            bool unattended = Array.IndexOf(args, "--install-only") >= 0 || Array.IndexOf(args, "--no-browser") >= 0;
            string title = setup ? "Alink Setup" : "Alink";
            try
            {
                Options options = Parse(args, setup);
                if (unattended)
                {
                    if (setup) Install(payload, options, delegate { });
                    if (!options.InstallOnly)
                        OpenLocal(setup ? options.Destination : AppDomain.CurrentDomain.BaseDirectory, false);
                    return 0;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                if (!setup)
                {
                    OpenLocal(AppDomain.CurrentDomain.BaseDirectory, true);
                    return 0;
                }

                bool installed = false;
                return SetupWindow(options.Destination, delegate(Action<string> status)
                {
                    Install(payload, options, status);
                    installed = true;
                    status("Opening local setup in your browser...");
                    OpenLocal(options.Destination, true);
                }, delegate { return installed; });
            }
            catch (Exception error)
            {
                if (!unattended) MessageBox.Show(error.Message, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }

    private static Options Parse(string[] args, bool setup)
    {
        var result = new Options();
        bool destination = false, data = false;
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--install-only":
                    if (!setup || result.InstallOnly) throw new ArgumentException("Unexpected installer option.");
                    result.InstallOnly = true;
                    break;
                case "--no-browser":
                    if (result.NoBrowser) throw new ArgumentException("Unexpected installer option.");
                    result.NoBrowser = true;
                    break;
                case "--destination":
                case "--data":
                    string flag = args[i];
                    if (!setup || (flag == "--destination" ? destination : data) ||
                        ++i >= args.Length || !Path.IsPathRooted(args[i]))
                        throw new ArgumentException("Use separate absolute installation and data paths.");
                    if (flag == "--destination") { destination = true; result.Destination = Path.GetFullPath(args[i]); }
                    else { data = true; result.Data = Path.GetFullPath(args[i]); }
                    break;
                default:
                    throw new ArgumentException("Unknown Alink option.");
            }
        }

        if (destination != data)
            throw new ArgumentException("Specify both the installation and data paths, or neither.");
        return result;
    }

    private static int SetupWindow(string destination, Action<Action<string>> run, Func<bool> installed)
    {
        int exit = 1;
        bool running = false;
        using (var form = new Form {
            Text = "Alink Setup", ClientSize = new Size(442, 208),
            StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false, MinimizeBox = false, AutoScaleMode = AutoScaleMode.Dpi
        })
        using (var status = new Label { Left = 20, Top = 62, Width = 400, Height = 56,
            Text = "Install for your Windows account only. No internet or additional runtime is needed." })
        using (var subtitle = new Label { Left = 20, Top = 21, Width = 400, Height = 37,
            AutoEllipsis = true, Text = destination })
        using (var progress = new ProgressBar { Left = 20, Top = 123, Width = 400, Height = 14,
            Style = ProgressBarStyle.Marquee, Visible = false })
        using (var install = new Button { Left = 204, Top = 159, Width = 108, Height = 30, Text = "Install Alink" })
        using (var cancel = new Button { Left = 320, Top = 159, Width = 100, Height = 30, Text = "Cancel" })
        using (var job = new BackgroundWorker())
        {
            form.Controls.AddRange(new Control[] { subtitle, status, progress, install, cancel });
            form.AcceptButton = install;
            form.CancelButton = cancel;
            form.FormClosing += delegate(object sender, FormClosingEventArgs e) { if (running) e.Cancel = true; };
            cancel.Click += delegate { form.Close(); };
            job.DoWork += delegate
            {
                run(delegate(string message) { form.BeginInvoke((Action)delegate { status.Text = message; }); });
            };
            job.RunWorkerCompleted += delegate(object sender, RunWorkerCompletedEventArgs e)
            {
                running = false;
                if (e.Error == null) exit = 0;
                else
                {
                    string message = e.Error.Message;
                    if (installed()) message = "Alink was installed, but could not open its WebUI.\n\n" + message +
                        "\n\nTo retry, open Alink.exe in the installation folder.";
                    MessageBox.Show(form, message, "Alink Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                form.Close();
            };
            install.Click += delegate
            {
                running = true;
                install.Enabled = cancel.Enabled = false;
                progress.Visible = true;
                status.Text = "Preparing the offline package...";
                job.RunWorkerAsync();
            };
            Application.Run(form);
        }
        return exit;
    }

    private static void Install(Stream payload, Options options, Action<string> status)
    {
        if (Directory.Exists(options.Destination) || File.Exists(options.Destination))
            throw new InvalidOperationException("This installation folder already exists. Alink Setup will not replace it. To use an installed copy, open Alink.exe in that folder.");
        var stage = Path.Combine(Path.GetTempPath(), "alink-setup-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        try
        {
            // The exact offline ZIP is embedded at build time; no network download,
            // package manager lookup or extracted script from the user's working directory.
            using (var archive = new ZipArchive(payload, ZipArchiveMode.Read, true))
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    string name = entry.FullName.Replace('/', '\\');
                    if (name.Length == 0 || name.IndexOf(':') >= 0) throw new IOException("The offline package contains an invalid entry.");
                    string path = Path.GetFullPath(Path.Combine(stage, name));
                    if (!path.StartsWith(stage + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("The offline package contains an invalid path.");
                    if (name.EndsWith("\\", StringComparison.Ordinal)) Directory.CreateDirectory(path);
                    else
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(path));
                        using (Stream from = entry.Open())
                        using (var to = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                            from.CopyTo(to);
                    }
                }

            string script = Path.Combine(stage, "alink-windows-x64", "alink-install-windows.ps1");
            if (!File.Exists(script)) throw new IOException("The offline Alink installer is missing.");
            status("Installing Alink for this Windows account...");
            // Inherit organization policy. RemoteSigned is scoped to this process
            // and its locally created, bundled scripts (never default/global policy).
            string discarded;
            int code = RunScript(script, out discarded, "-Destination", options.Destination, "-DataDirectory", options.Data);
            if (code != 0)
                throw new InvalidOperationException("Alink could not be installed. Check that the destination and data folders are available and that Windows permits the installer to run. An existing installation is not replaced.");
        }
        finally
        {
            // All extracted paths above are descendants of this private, newly
            // created staging directory; the installer itself has already exited.
            for (int attempt = 0; ; attempt++)
            {
                try { Directory.Delete(stage, true); break; }
                catch (IOException) { if (attempt == 5) break; }
                catch (UnauthorizedAccessException) { if (attempt == 5) break; }
                Thread.Sleep(150 * (attempt + 1));
            }
        }
    }

    private static void OpenLocal(string destination, bool openBrowser)
    {
        string script = Path.Combine(destination, "alink.ps1");
        string start = Path.Combine(destination, "start-alink.vbs");
        string result;
        if (!File.Exists(script) || !File.Exists(start))
            throw new InvalidOperationException("The Alink installation is incomplete. Use a new setup package.");

        // Reuse a running installation; its local CLI proves that it owns the
        // listener before a browser can open. Do not open a guessed port or URL.
        if (RunScript(script, out result, "local-ui-url") != 0)
        {
            var startInfo = new ProcessStartInfo(Path.Combine(SystemDir, "wscript.exe"), Quote(start));
            startInfo.WorkingDirectory = destination;
            startInfo.UseShellExecute = false;
            using (var launcher = Process.Start(startInfo)) { }

            var deadline = Stopwatch.StartNew();
            do
            {
                if (RunScript(script, out result, "local-ui-url") == 0) break;
                result = "";
                Thread.Sleep(250);
            }
            while (deadline.Elapsed < TimeSpan.FromSeconds(18));
        }

        // This string is a short-lived local grant. Never write it to stdout,
        // logs, install files, or a subprocess command shell.
        string clean = result.TrimEnd('\r', '\n');
        Uri url;
        if (!Uri.TryCreate(clean, UriKind.Absolute, out url) || url.Scheme != Uri.UriSchemeHttp ||
            url.Host != "127.0.0.1" || url.Port < 1 || !clean.StartsWith("http://127.0.0.1:", StringComparison.Ordinal) || url.AbsolutePath != "/" ||
            url.UserInfo.Length != 0 || url.Query.Length != 0 || clean.IndexOfAny(new[] { '\r', '\n' }) >= 0 ||
            !Regex.IsMatch(url.Fragment, @"\A#pair=[A-Za-z0-9_.~-]{16,200}\z", RegexOptions.CultureInvariant))
            throw new InvalidOperationException("The local setup page is not ready. Check that Alink can use its local ports, then open Alink.exe again.");

        if (openBrowser)
        {
            try { using (var browser = Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { } }
            catch (Win32Exception) { throw new InvalidOperationException("Windows could not open your default browser."); }
        }
    }

    private static int RunScript(string path, out string stdout, params string[] args)
    {
        var arguments = new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", path };
        var startInfo = new ProcessStartInfo(PowerShell, String.Join(" ", Array.ConvertAll(arguments, Quote)) +
            (args.Length == 0 ? "" : " " + String.Join(" ", Array.ConvertAll(args, Quote))));
        startInfo.WorkingDirectory = Path.GetDirectoryName(path);
        startInfo.UseShellExecute = false;
        startInfo.CreateNoWindow = true;
        startInfo.RedirectStandardOutput = startInfo.RedirectStandardError = true;
        using (var child = Process.Start(startInfo))
        {
            var output = child.StandardOutput.ReadToEndAsync();
            var errors = child.StandardError.ReadToEndAsync();
            child.WaitForExit();
            stdout = output.GetAwaiter().GetResult();
            errors.GetAwaiter().GetResult();
            return child.ExitCode;
        }
    }

    private static string Quote(string value)
    {
        // Windows CRT argument quoting: double runs of backslashes only when
        // they precede a literal quote or the closing quote.
        if (value.IndexOfAny(new[] { '\0', '"' }) >= 0) throw new ArgumentException("Invalid Windows launch argument.");
        return "\"" + value + Regex.Match(value, @"\\*\z").Value + "\"";
    }
}
