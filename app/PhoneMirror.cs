// iPhone Mirror: starts the AirPlay engine (engine\server.js) on the iPhone's USB network link.
// C# 5 / .NET Framework 4, so the compiler that ships with Windows can build it.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--status")
        {
            // Diagnostic: write what the app detects, then exit.
            var l = UsbLink.Find();
            File.WriteAllText(Path.Combine(Paths.Data, "status.txt"),
                "phone on USB: " + UsbLink.PhonePluggedIn() + "\r\nlink: " +
                (l == null ? "none" : l.Name + " " + l.Address) + "\r\nengine: " + (Paths.Missing() ?? "ready") + "\r\n");
            return;
        }
        bool first;
        using (new Mutex(true, "iPhoneMirrorUsbApp", out first))
        {
            if (!first)
            {
                MessageBox.Show("iPhone Mirror is already open.", "iPhone Mirror");
                return;
            }
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
        }
    }
}

static class Paths
{
    public static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    public static readonly string Engine = Path.Combine(Root, @"engine\server.js");
    public static readonly string Node = Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles"), @"nodejs\node.exe");

    // Names what the engine needs but this PC lacks, or null.
    public static string Missing()
    {
        if (!File.Exists(Engine)) return "engine\\server.js";
        if (!File.Exists(Node)) return "Node.js";
        bool ffmpeg = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';').Any(d =>
        {
            try { return File.Exists(Path.Combine(d.Trim('"'), "ffmpeg.exe")); } catch (ArgumentException) { return false; }
        });
        return ffmpeg ? null : "FFmpeg";
    }

    public static string Data
    {
        get { return Directory.CreateDirectory(Path.Combine(Root, "data")).FullName; }
    }
}

class UsbLink
{
    public string Name, Address;
    public int Index;

    // The network adapter Apple's driver creates while Personal Hotspot runs over the cable.
    public static UsbLink Find()
    {
        foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (nic.OperationalStatus != OperationalStatus.Up ||
                nic.Description.IndexOf("Apple", StringComparison.OrdinalIgnoreCase) < 0) continue;
            var props = nic.GetIPProperties();
            var ip = props.UnicastAddresses.FirstOrDefault(a =>
                a.Address.AddressFamily == AddressFamily.InterNetwork &&
                !a.Address.ToString().StartsWith("169.254."));
            if (ip == null) continue;
            return new UsbLink { Name = nic.Name, Address = ip.Address.ToString(), Index = props.GetIPv4Properties().Index };
        }
        return null;
    }

    public static bool PhonePluggedIn()
    {
        try
        {
            using (var s = new ManagementObjectSearcher(
                "SELECT DeviceID FROM Win32_PnPEntity WHERE DeviceID LIKE 'USB\\\\VID_05AC%'"))
            using (var found = s.Get())
                return found.Count > 0;
        }
        catch (ManagementException) { return false; }
    }

    [DllImport("iphlpapi.dll")]
    static extern int GetBestInterface(uint destination, out uint index);

    // True when Windows sends the PC's own internet traffic through the phone.
    public bool CarriesInternet()
    {
        uint best;
        uint dest = BitConverter.ToUInt32(IPAddress.Parse("1.1.1.1").GetAddressBytes(), 0);
        return GetBestInterface(dest, out best) == 0 && best == Index;
    }
}

class Engine
{
    Process process;
    public string Address { get; private set; }
    public bool Running { get { return process != null && !process.HasExited; } }
    public event Action<string> Line;
    public event Action Exited;

    public void Start(string address, string options)
    {
        var info = new ProcessStartInfo(Paths.Node, "\"" + Paths.Engine + "\" --ip " + address + options)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = Paths.Data
        };

        var p = new Process { StartInfo = info, EnableRaisingEvents = true };
        DataReceivedEventHandler onLine = (s, e) => { if (e.Data != null && Line != null) Line(e.Data); };
        p.OutputDataReceived += onLine;
        p.ErrorDataReceived += onLine;
        p.Exited += (s, e) => { if (p == process && Exited != null) Exited(); };
        process = p;
        Address = address;
        p.Start();
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
    }

    // Closing its input lets the engine tell the iPhone it is leaving; kill only if it hangs.
    public void Stop()
    {
        var p = process;
        process = null;
        Address = null;
        if (p == null || p.HasExited) return;
        p.StandardInput.Close();
        if (!p.WaitForExit(3000)) { p.Kill(); p.WaitForExit(2000); }
    }
}

class MainForm : Form
{
    static readonly Color Back = Color.FromArgb(24, 26, 31), Panel = Color.FromArgb(34, 37, 44),
        Ink = Color.FromArgb(238, 240, 244), Soft = Color.FromArgb(165, 171, 184),
        Good = Color.FromArgb(76, 195, 138), Wait = Color.FromArgb(240, 180, 80), Accent = Color.FromArgb(64, 132, 246);

    readonly Engine engine = new Engine();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 2000 };
    readonly object logLock = new object();
    readonly string logFile = Path.Combine(Paths.Data, "engine.log");
    readonly string settingsFile = Path.Combine(Paths.Data, "settings.txt");

    Label dot, title, hint;
    ComboBox quality, fps;
    CheckBox lowDelay, sound, fullscreen;
    Button toggle, firewall, saveData;
    bool wanted = true, checking, connected, closing;
    UsbLink link;

    static readonly string[] Sizes = { "1920x1080", "2560x1440" };

    public MainForm()
    {
        Text = "iPhone Mirror";
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96, 96);
        ClientSize = new Size(460, 430);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Back;
        ForeColor = Ink;
        Font = new Font("Segoe UI", 10f);

        dot = Add(new Label { Text = "\u25CF", Font = new Font("Segoe UI", 18f), ForeColor = Wait }, 20, 16, 34, 40);
        title = Add(new Label { Font = new Font("Segoe UI Semibold", 15f), Text = "Checking the cable..." }, 54, 20, 390, 34);
        hint = Add(new Label { ForeColor = Soft }, 56, 58, 384, 92);

        Add(new Label { Text = "Picture quality", ForeColor = Soft }, 24, 164, 150, 24);
        quality = Add(Combo("Standard (1080p)", "Sharp (1440p)"), 190, 160, 246, 30);
        Add(new Label { Text = "Frame rate", ForeColor = Soft }, 24, 204, 150, 24);
        fps = Add(Combo("60 fps", "30 fps"), 190, 200, 246, 30);

        sound = Add(new CheckBox { Text = "Play iPhone audio on this PC", Checked = true }, 26, 240, 400, 26);
        lowDelay = Add(new CheckBox { Text = "Lowest delay (sound may drift from picture)" }, 26, 268, 410, 26);
        fullscreen = Add(new CheckBox { Text = "Open full screen (F or double-click switches)" }, 26, 296, 410, 26);

        toggle = Add(MakeButton("Stop", Accent), 24, 338, 412, 40);
        firewall = Add(MakeButton("Allow through firewall", Panel), 24, 386, 202, 32);
        saveData = Add(MakeButton("Save mobile data", Panel), 234, 386, 202, 32);

        saveData.Visible = false;

        LoadSettings();
        EventHandler changed = (s, e) => { SaveSettings(); if (engine.Running) { engine.Stop(); connected = false; Poll(); } };
        quality.SelectedIndexChanged += changed;
        fps.SelectedIndexChanged += changed;
        sound.CheckedChanged += changed;
        lowDelay.CheckedChanged += changed;
        fullscreen.CheckedChanged += changed;

        toggle.Click += (s, e) =>
        {
            wanted = !wanted;
            if (!wanted) { engine.Stop(); connected = false; }
            toggle.Text = wanted ? "Stop" : "Start";
            Poll();
        };
        firewall.Click += (s, e) => AllowFirewall();
        saveData.Click += (s, e) => PreferOtherInternet();

        engine.Line += OnEngineLine;
        engine.Exited += () => OnUi(() => { connected = false; if (wanted) FailedToRun(); });
        timer.Tick += (s, e) => Poll();
        Shown += (s, e) => { File.WriteAllText(logFile, ""); timer.Start(); Poll(); };
        FormClosing += (s, e) => { closing = true; timer.Stop(); engine.Stop(); };
    }

    T Add<T>(T c, int x, int y, int w, int h) where T : Control
    {
        c.SetBounds(x, y, w, h);
        Controls.Add(c);
        return c;
    }

    static ComboBox Combo(params string[] items)
    {
        var c = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        c.Items.AddRange(items);
        c.SelectedIndex = 0;
        return c;
    }

    static Button MakeButton(string text, Color back)
    {
        var b = new Button { Text = text, FlatStyle = FlatStyle.Flat, BackColor = back, ForeColor = Color.White };
        b.FlatAppearance.BorderSize = 0;
        return b;
    }

    void OnUi(Action action)
    {
        if (closing || !IsHandleCreated) return;
        try { BeginInvoke(action); } catch (InvalidOperationException) { }
    }

    void Show(Color color, string heading, string text)
    {
        dot.ForeColor = color;
        title.Text = heading;
        hint.Text = text;
    }

    // Device checks can be slow, so they run off the UI thread.
    void Poll()
    {
        if (checking || closing) return;
        checking = true;
        ThreadPool.QueueUserWorkItem(_ =>
        {
            UsbLink found = null;
            bool plugged = false, internet = false;
            try
            {
                found = UsbLink.Find();
                plugged = found != null || UsbLink.PhonePluggedIn();
                internet = found != null && found.CarriesInternet();
            }
            catch (NetworkInformationException) { }
            OnUi(() => { checking = false; Update(found, plugged, internet); });
        });
    }

    void Update(UsbLink found, bool plugged, bool internet)
    {
        link = found;
        saveData.Visible = internet;  // only offered while the PC is using the phone's data

        if (!wanted) { Show(Soft, "Stopped", "Press Start to mirror your iPhone."); return; }
        var missing = Paths.Missing();
        if (missing != null)
        {
            Show(Wait, missing + " is missing", "iPhone Mirror needs it to run. Install or restore it, then open the app again.");
            return;
        }
        if (engine.Running && (link == null || link.Address != engine.Address)) { engine.Stop(); connected = false; }
        if (link == null)
        {
            if (plugged)
                Show(Wait, "Turn on Personal Hotspot",
                    "Unlock the iPhone and tap Trust if asked. Then open Settings > Personal Hotspot and turn on Allow Others to Join.");
            else
                Show(Wait, "Plug in your iPhone", "Use a USB cable that supports data, then unlock the iPhone.");
            return;
        }
        if (!engine.Running) StartEngine();
        if (!engine.Running) return;
        if (connected)
            Show(Good, "Mirroring over USB", internet
                ? "Your PC is also using the iPhone for internet. Click Save mobile data to stop that."
                : "Picture and sound are coming through the cable. To finish, stop Screen Mirroring on the iPhone.");
        else
            Show(Good, "Ready to mirror",
                "On the iPhone, open Control Center, tap Screen Mirroring, then choose iPhone Mirror. If it isn't listed, click Allow through firewall.");
    }

    void StartEngine()
    {
        var o = new StringBuilder(" --size " + Sizes[quality.SelectedIndex] + " --fps " + (fps.SelectedIndex == 0 ? 60 : 30));
        if (!sound.Checked) o.Append(" --mute");
        if (lowDelay.Checked) o.Append(" --fast");
        if (fullscreen.Checked) o.Append(" --fullscreen");
        try { engine.Start(link.Address, o.ToString()); }
        catch (Win32Exception ex) { wanted = false; toggle.Text = "Start"; Show(Wait, "Could not start", ex.Message); }
    }

    void FailedToRun()
    {
        wanted = false;
        toggle.Text = "Start";
        Show(Wait, "Mirroring stopped unexpectedly", "Press Start to try again. Details are in data\\engine.log.");
    }

    void OnEngineLine(string line)
    {
        lock (logLock) File.AppendAllText(logFile, line + Environment.NewLine);
        int at = line.IndexOf("Open connections: ", StringComparison.Ordinal);
        int count;
        if (at >= 0 && int.TryParse(line.Substring(at + 18).Trim(), out count))
            OnUi(() => { connected = count > 0; Poll(); });
    }

    // Windows shows its own administrator prompt for both actions below.
    bool RunElevated(string file, string arguments)
    {
        try
        {
            using (var p = Process.Start(new ProcessStartInfo(file, arguments)
                { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden }))
            {
                p.WaitForExit();
                return p.ExitCode == 0;
            }
        }
        catch (Win32Exception) { return false; }
    }

    void AllowFirewall()
    {
        // Only this program, and only devices on the iPhone's hotspot network.
        bool ok = RunElevated("netsh.exe", "advfirewall firewall add rule name=\"iPhone Mirror (USB)\" dir=in action=allow " +
            "profile=any remoteip=172.20.10.0/28 program=\"" + Paths.Node + "\"");
        MessageBox.Show(this, ok ? "Done. Your iPhone can now reach this app over the cable."
            : "The firewall was not changed.", Text);
    }

    void PreferOtherInternet()
    {
        if (link == null) return;
        bool ok = RunElevated("netsh.exe", "interface ipv4 set interface " + link.Index + " metric=5000");
        if (!ok) MessageBox.Show(this, "The network setting was not changed.", Text);
        Poll();
    }

    void LoadSettings()
    {
        if (!File.Exists(settingsFile)) return;
        var v = new Dictionary<string, int>();
        foreach (var parts in File.ReadAllLines(settingsFile).Select(l => l.Split('=')))
        {
            int n;
            if (parts.Length == 2 && int.TryParse(parts[1], out n)) v[parts[0]] = n;
        }
        int x;
        if (v.TryGetValue("quality", out x) && x >= 0 && x < quality.Items.Count) quality.SelectedIndex = x;
        if (v.TryGetValue("fps", out x) && x >= 0 && x < fps.Items.Count) fps.SelectedIndex = x;
        if (v.TryGetValue("sound", out x)) sound.Checked = x == 1;
        if (v.TryGetValue("lowDelay", out x)) lowDelay.Checked = x == 1;
        if (v.TryGetValue("fullscreen", out x)) fullscreen.Checked = x == 1;
    }

    void SaveSettings()
    {
        File.WriteAllLines(settingsFile, new[] {
            "quality=" + quality.SelectedIndex, "fps=" + fps.SelectedIndex, "sound=" + (sound.Checked ? 1 : 0),
            "lowDelay=" + (lowDelay.Checked ? 1 : 0), "fullscreen=" + (fullscreen.Checked ? 1 : 0) });
    }
}
