using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class DesktopLauncher
{
    [STAThread]
    private static int Main()
    {
        try
        {
            string launcherDir = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar));
            string repo = Directory.GetParent(launcherDir).FullName;
            string desktop = Path.Combine(repo, "apps", "desktop");
            string cache = Path.Combine(repo, ".cache");
            string toolchain = Path.Combine(cache, "lean-toolchain");
            string nodeDir = Path.Combine(toolchain, "node-v24.22.3-win-x64");
            string node = Path.Combine(nodeDir, "node.exe");
            string electron = Path.Combine(desktop, "node_modules", "electron", "dist", "electron.exe");
            string profile = Path.Combine(desktop, ".desktop-build", "development", "project");
            string userData = Path.Combine(cache, "lean-electron-user-data");
            string patch = Path.Combine(launcherDir, "lean.patch.yml");

            RequireFile(electron);
            RequireFile(patch);
            RequireFile(Path.Combine(desktop, "lib", "main.js"));

            var launch = new ProcessStartInfo(electron, "\"--user-data-dir=" + userData + "\" \"" + desktop + "\"");
            launch.WorkingDirectory = desktop;
            launch.UseShellExecute = false;
            launch.CreateNoWindow = true;
            var environment = launch.EnvironmentVariables;
            environment["PATH"] = nodeDir + ";" + environment["PATH"];
            environment["DSH_HOME"] = Path.Combine(cache, "lean-home");
            environment["DSH_AGENTS_HOME"] = Path.Combine(cache, "lean-agents");
            environment["DSH_TELEMETRY_DISABLED"] = "1";
            environment["DSH_DESKTOP_LEAN_PATCH"] = patch;
            environment["DSH_DESKTOP_USER_DATA_DIR"] = userData;
            environment["DSH_DESKTOP_DSH_DIR"] = profile;
            environment["DSH_DESKTOP_OPEN_DEVTOOLS"] = "0";
            environment["COREPACK_HOME"] = Path.Combine(toolchain, "corepack");
            environment["npm_config_cache"] = Path.Combine(toolchain, "npm-cache");
            environment["PNPM_HOME"] = Path.Combine(toolchain, "pnpm-home");
            environment["electron_config_cache"] = Path.Combine(toolchain, "electron-cache");
            environment.Remove("ELECTRON_RUN_AS_NODE");
            environment.Remove("DSH_DESKTOP_HOST_INSPECT_PORT");

            if (!IsRuntimeReady(profile))
            {
                RequireFile(node);
                PrepareRuntime(node, repo, desktop, profile, launch);
            }

            using (Process process = Process.Start(launch))
            {
                return 0;
            }
        }
        catch (Exception error)
        {
            MessageBox.Show("无法启动 DeepSeek Harness 精简版。\r\n\r\n" + error.Message,
                "DeepSeek Harness 精简版", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void RequireFile(string path)
    {
        if (!File.Exists(path)) throw new FileNotFoundException("缺少启动所需文件。\r\n" + path);
    }

    private static bool IsRuntimeReady(string profile)
    {
        string modules = Path.Combine(profile, "node_modules", "@deepseek-ai");
        return File.Exists(Path.Combine(profile, "desktop-runtime.json"))
            && File.Exists(Path.Combine(modules, "dsh-desktop-host", "lib", "index.js"))
            && File.Exists(Path.Combine(modules, "dsh-web-frontend", "dist", "index.html"));
    }

    private static void PrepareRuntime(string node, string repo, string desktop, string profile, ProcessStartInfo launch)
    {
        string identifier;
        using (var hash = SHA256.Create())
        {
            identifier = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(profile.ToUpperInvariant())));
        }

        using (var preparation = new Mutex(false, @"Local\DeepSeekHarnessDesktop-" + identifier))
        {
            try
            {
                if (!preparation.WaitOne(TimeSpan.FromSeconds(45)))
                    throw new TimeoutException("运行目录仍在准备中，请稍后再打开。");
            }
            catch (AbandonedMutexException) { }

            try
            {
                if (IsRuntimeReady(profile)) return;
                string script = Path.Combine(desktop, "scripts", "dev.ts");
                var prepare = new ProcessStartInfo(node, "--import tsx/esm \"" + script + "\" --skip-build --prepare-only");
                prepare.WorkingDirectory = repo;
                prepare.UseShellExecute = false;
                prepare.CreateNoWindow = true;
                prepare.RedirectStandardError = true;
                foreach (string key in launch.EnvironmentVariables.Keys)
                    prepare.EnvironmentVariables[key] = launch.EnvironmentVariables[key];
                prepare.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");

                using (Process child = Process.Start(prepare))
                {
                    string diagnostic = child.StandardError.ReadToEnd().Trim();
                    child.WaitForExit();
                    if (child.ExitCode != 0 || !IsRuntimeReady(profile))
                        throw new InvalidOperationException("准备桌面运行目录失败。\r\n" + diagnostic);
                }
            }
            finally
            {
                preparation.ReleaseMutex();
            }
        }
    }
}
