import AppKit
import Darwin
import Foundation

private struct LauncherError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

private struct Runtime {
    let node: URL
    let package: URL
    let environment: [String: String]

    func process(_ command: String, capture: Bool = false) -> (Process, Pipe?) {
        let p = Process()
        p.executableURL = node
        p.arguments = [package.appendingPathComponent("bin/alink.js").path, command]
        p.currentDirectoryURL = package
        p.environment = environment
        p.standardInput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        let pipe = capture ? Pipe() : nil
        if let pipe { p.standardOutput = pipe }
        else { p.standardOutput = FileHandle.nullDevice }
        return (p, pipe)
    }

    func shortCommand(_ command: String, capture: Bool = false) throws -> String {
        let (p, pipe) = process(command, capture: capture)
        let finished = DispatchSemaphore(value: 0)
        p.terminationHandler = { _ in finished.signal() }
        try p.run()
        if finished.wait(timeout: .now() + 5) == .timedOut {
            if p.isRunning { p.terminate() }
            throw LauncherError("Alink did not answer in time.")
        }
        guard p.terminationStatus == 0 else { throw LauncherError("Alink could not complete local setup.") }
        guard let pipe else { return "" }
        guard let output = try pipe.fileHandleForReading.read(upToCount: 1024),
              let text = String(data: output, encoding: .utf8) else {
            throw LauncherError("Alink did not return a valid setup link.")
        }
        return text
    }
}

@MainActor
private final class Launcher: NSObject, NSApplicationDelegate {
    private var runtime: Runtime?
    private var server: Process?
    private var instanceLock: Int32 = -1
    private var pairing = false
    private var quitting = false
    private var quitRequestedAt: UUID?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let mainMenu = NSMenu()
        let item = NSMenuItem()
        mainMenu.addItem(item)
        let menu = NSMenu()
        let setup = NSMenuItem(title: "Open Alink Setup", action: #selector(openSetup), keyEquivalent: "o")
        setup.target = self
        menu.addItem(setup)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Alink", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = menu
        NSApp.mainMenu = mainMenu

        do {
            guard let resources = Bundle.main.resourceURL else {
                throw LauncherError("The Alink application is incomplete. Extract it from the original ZIP again.")
            }
            let node = resources.appendingPathComponent("runtime/node")
            let package = resources.appendingPathComponent("runtime/app", isDirectory: true)
            guard FileManager.default.isExecutableFile(atPath: node.path) else {
                throw LauncherError("The bundled runtime is missing. Extract the complete Alink application again.")
            }
            let original = ProcessInfo.processInfo.environment
            let home: URL
            if let override = original["ALINK_DESKTOP_HOME"] {
                guard override.hasPrefix("/") else { throw LauncherError("The desktop data directory must be an absolute path.") }
                home = URL(fileURLWithPath: override).standardizedFileURL
            } else {
                let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                home = support.appendingPathComponent("Alink/Desktop", isDirectory: true)
            }
            try lockProfile(home: home)
            // Do not inherit arbitrary Node hooks, CLI credentials or another
            // running copy's ALINK_/DEVSPACE_ configuration from launchd.
            var environment = original.filter { ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"].contains($0.key) }
            environment["PATH"] = node.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"
            environment["ALINK_HOME"] = home.path
            let runtime = Runtime(node: node, package: package, environment: environment)
            self.runtime = runtime
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                do {
                    _ = try runtime.shortCommand("init")
                    DispatchQueue.main.async { self?.startServer(runtime) }
                } catch {
                    DispatchQueue.main.async {
                        self?.problem("Alink could not initialize its desktop data folder. Check that it is accessible and is not being used by another app.")
                        NSApp.terminate(nil)
                    }
                }
            }
        } catch {
            problem((error as? LauncherError)?.message ?? "Alink could not open its desktop data folder.")
            NSApp.terminate(nil)
        }
    }

    private func lockProfile(home: URL) throws {
        let parent = home.deletingLastPathComponent()
        guard parent.path != home.path else { throw LauncherError("Choose a dedicated desktop data directory.") }
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let lock = parent.appendingPathComponent(home.lastPathComponent + ".launcher.lock")
        let fd = Darwin.open(lock.path, O_WRONLY | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
        guard fd >= 0 else { throw LauncherError("Alink could not secure its desktop data folder.") }
        var stat = Darwin.stat()
        guard fstat(fd, &stat) == 0, stat.st_mode & S_IFMT == S_IFREG, stat.st_uid == geteuid(),
              stat.st_mode & (S_IWGRP | S_IWOTH) == 0, flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            Darwin.close(fd)
            throw LauncherError("Alink is already open for this desktop data folder, or the folder is not private.")
        }
        instanceLock = fd
    }

    private func startServer(_ runtime: Runtime) {
        guard !quitting else { return }
        let (p, _) = runtime.process("serve")
        p.terminationHandler = { [weak self] terminated in
            DispatchQueue.main.async { self?.serverStopped(terminated) }
        }
        do {
            try p.run()
            server = p
            openSetup()
        } catch {
            problem("Alink could not start its bundled runtime.")
            NSApp.terminate(nil)
        }
    }

    @objc private func openSetup() {
        guard !pairing, !quitting, let runtime, let server, server.isRunning else { return }
        pairing = true
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let deadline = ProcessInfo.processInfo.systemUptime + 15
            var link: URL?
            while server.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
                if let line = try? runtime.shortCommand("local-ui-url", capture: true),
                   let url = Self.safeSetupURL(line) {
                    link = url
                    break
                }
                Thread.sleep(forTimeInterval: 0.2)
            }
            let readyLink = link
            DispatchQueue.main.async {
                guard let self else { return }
                self.pairing = false
                guard !self.quitting, self.server === server, server.isRunning else { return }
                if let readyLink, NSWorkspace.shared.open(readyLink) {
                    // Optional Launch Services smoke-test evidence only. Never
                    // print the URL (it contains a short-lived pairing grant).
                    print("Alink opened local setup in the default browser.")
                    fflush(stdout)
                    return
                }
                self.problem("Alink could not open local setup. Confirm a default browser is installed, then choose Open Alink Setup from the Alink menu.")
            }
        }
    }

    // Pairing grants are intentionally never written to stdout, logs or files by the launcher.
    private nonisolated static func safeSetupURL(_ line: String) -> URL? {
        guard line.hasSuffix("\n"), !line.dropLast().contains("\n"),
              let parts = URLComponents(string: String(line.dropLast())),
              parts.scheme == "http", parts.host == "127.0.0.1", parts.path == "/",
              parts.user == nil, parts.password == nil, parts.query == nil,
              let port = parts.port, (1...65535).contains(port),
              let fragment = parts.percentEncodedFragment,
              fragment.range(of: #"^pair=[A-Za-z0-9_-]{24,256}$"#, options: .regularExpression) != nil else { return nil }
        return parts.url
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openSetup()
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let server, server.isRunning else { quitting = true; return .terminateNow }
        guard !quitting else { return .terminateLater }
        quitting = true
        let generation = UUID()
        quitRequestedAt = generation
        // Only signal the Process this application launched. Alink's own safe
        // shutdown checks can refuse while work is active; never force-kill.
        server.terminate()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self, self.quitRequestedAt == generation else { return }
            self.quitting = false
            self.quitRequestedAt = nil
            sender.reply(toApplicationShouldTerminate: false)
            self.problem("Alink has not shut down safely. Wait for active work to finish, then try quitting again.")
        }
        return .terminateLater
    }

    private func serverStopped(_ process: Process) {
        guard server === process else { return }
        server = nil
        if quitting {
            quitRequestedAt = nil
            NSApp.reply(toApplicationShouldTerminate: true)
        } else if process.terminationReason == .exit && process.terminationStatus == 0 {
            NSApp.terminate(nil)
        } else {
            problem("Alink stopped. If another Alink instance is open, close it before reopening this application.")
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if instanceLock >= 0 { Darwin.close(instanceLock) }
    }

    private func problem(_ message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Alink"
        alert.informativeText = message
        alert.runModal()
    }
}

@main
private struct AlinkDesktop {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let launcher = Launcher()
        app.delegate = launcher
        app.setActivationPolicy(.regular)
        withExtendedLifetime(launcher) { app.run() }
    }
}
