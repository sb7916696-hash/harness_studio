// The parts of the desktop driver that have to be fast, compiled once when desktop-driver.ps1 starts (C# 5: Windows PowerShell's compiler).
//  Snap: reads a whole window in ONE request to the program (a cached subtree). Reading control by control costs a call into the other
//        program for each, which took seconds for a chat window.
//  Veil: keeps the windows of programs Harness-Studio started out of the user's sight while they stay "shown" for Windows, so their
//        content can still be read: fully transparent, clicks pass through, below everything, never the focus.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class Snap {
  static readonly AutomationProperty[] Props = new AutomationProperty[] {
    AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.AutomationIdProperty, AutomationElement.ClassNameProperty,
    AutomationElement.BoundingRectangleProperty, AutomationElement.IsKeyboardFocusableProperty, AutomationElement.IsEnabledProperty,
    AutomationElement.IsPasswordProperty, AutomationElement.IsOffscreenProperty,
    ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty, SelectionItemPattern.IsSelectedProperty, TogglePattern.ToggleStateProperty,
    ExpandCollapsePattern.ExpandCollapseStateProperty,
    AutomationElement.IsInvokePatternAvailableProperty, AutomationElement.IsSelectionItemPatternAvailableProperty, AutomationElement.IsTogglePatternAvailableProperty,
    AutomationElement.IsExpandCollapsePatternAvailableProperty, AutomationElement.IsValuePatternAvailableProperty, AutomationElement.IsTextPatternAvailableProperty,
    AutomationElement.IsScrollPatternAvailableProperty,
  };
  static readonly KeyValuePair<string, AutomationProperty>[] Patterns = new KeyValuePair<string, AutomationProperty>[] {
    new KeyValuePair<string, AutomationProperty>("invoke", AutomationElement.IsInvokePatternAvailableProperty),
    new KeyValuePair<string, AutomationProperty>("select", AutomationElement.IsSelectionItemPatternAvailableProperty),
    new KeyValuePair<string, AutomationProperty>("toggle", AutomationElement.IsTogglePatternAvailableProperty),
    new KeyValuePair<string, AutomationProperty>("expand", AutomationElement.IsExpandCollapsePatternAvailableProperty),
    new KeyValuePair<string, AutomationProperty>("value", AutomationElement.IsValuePatternAvailableProperty),
    new KeyValuePair<string, AutomationProperty>("text", AutomationElement.IsTextPatternAvailableProperty),
    new KeyValuePair<string, AutomationProperty>("scroll", AutomationElement.IsScrollPatternAvailableProperty),
  };
  /// The controls of the last snapshot by id ("n0", "n1", ...).
  public static Hashtable Els = new Hashtable();
  public static int Seq = 0;
  /// "subtree" (one request) or "walk" (control by control, when the program does not answer the one request).
  public static string How = "";

  static CacheRequest Request(TreeScope scope) {
    CacheRequest cr = new CacheRequest();
    foreach (AutomationProperty p in Props) cr.Add(p);
    cr.TreeScope = scope;
    cr.TreeFilter = Automation.ControlViewCondition;
    return cr;
  }

  static object Cached(AutomationElement e, AutomationProperty p) {
    try { object v = e.GetCachedPropertyValue(p, true); return v == AutomationElement.NotSupported ? null : v; } catch { return null; }
  }
  static string Str(AutomationElement e, AutomationProperty p) { return (Cached(e, p) as string) ?? ""; }
  static bool Is(AutomationElement e, AutomationProperty p) { object v = Cached(e, p); return v is bool && (bool)v; }

  public static void Quote(StringBuilder b, string s) {
    b.Append('"');
    foreach (char c in s) {
      if (c == '"' || c == '\\') { b.Append('\\').Append(c); }
      else if (c < ' ' || c > '~') { b.Append("\\u").Append(((int)c).ToString("x4")); }
      else b.Append(c);
    }
    b.Append('"');
  }
  static void Field(StringBuilder b, string name, bool v) { b.Append(",\"").Append(name).Append("\":").Append(v ? "true" : "false"); }
  static void Field(StringBuilder b, string name, string v) { b.Append(",\"").Append(name).Append("\":"); Quote(b, v); }

  static int Px(double v) { return v > 1000000 ? 1000000 : v < -1000000 ? -1000000 : (int)Math.Round(v); }
  static void Rect(StringBuilder b, AutomationElement e) {
    object v = Cached(e, AutomationElement.BoundingRectangleProperty);
    b.Append(",\"rect\":[");
    if (v is System.Windows.Rect && !((System.Windows.Rect)v).IsEmpty && !double.IsInfinity(((System.Windows.Rect)v).Width)) {
      System.Windows.Rect r = (System.Windows.Rect)v;
      b.Append(Px(r.Left)).Append(',').Append(Px(r.Top)).Append(',').Append(Px(r.Right)).Append(',').Append(Px(r.Bottom));
    } else b.Append("0,0,0,0");
    b.Append(']');
  }

  static List<AutomationElement> Children(AutomationElement e, bool cached, CacheRequest one) {
    List<AutomationElement> kids = new List<AutomationElement>();
    if (cached) {
      AutomationElementCollection c = null;
      try { c = e.CachedChildren; } catch { }
      if (c != null) foreach (AutomationElement k in c) kids.Add(k);
      return kids;
    }
    AutomationElement next = TreeWalker.ControlViewWalker.GetFirstChild(e, one);
    while (next != null) { kids.Add(next); next = TreeWalker.ControlViewWalker.GetNextSibling(next, one); }
    return kids;
  }

  static bool PlainText(AutomationElement e) {
    ControlType ct = Cached(e, AutomationElement.ControlTypeProperty) as ControlType;
    return ct == ControlType.Text && Is(e, AutomationElement.IsOffscreenProperty) && !Is(e, AutomationElement.IsKeyboardFocusableProperty);
  }

  // How much a window holds over the limits. A long chat is cut at its oldest texts (scrolled out of sight), never at its end:
  // the newest answer and the message box come last.
  static void Over(AutomationElement root, int maxNodes, int maxDepth, int maxChars, out int nodesOver, out int charsOver) {
    int nodes = 0, chars = 0;
    Stack<KeyValuePair<AutomationElement, int>> stack = new Stack<KeyValuePair<AutomationElement, int>>();
    stack.Push(new KeyValuePair<AutomationElement, int>(root, 0));
    while (stack.Count > 0) {
      KeyValuePair<AutomationElement, int> item = stack.Pop();
      if (Is(item.Key, AutomationElement.IsPasswordProperty)) continue;
      string name = Str(item.Key, AutomationElement.NameProperty);
      string value = Cached(item.Key, ValuePattern.ValueProperty) as string;
      if (name != "" || !string.IsNullOrEmpty(value) || Is(item.Key, AutomationElement.IsKeyboardFocusableProperty)) {
        nodes++;
        chars += Math.Min(20000, name.Length) + (value == null ? 0 : Math.Min(20000, value.Length));
      }
      if (item.Value < maxDepth) foreach (AutomationElement k in Children(item.Key, true, null)) stack.Push(new KeyValuePair<AutomationElement, int>(k, item.Value + 1));
    }
    nodesOver = nodes - maxNodes; charsOver = chars - maxChars;
  }

  public static string Take(long hwnd, int maxNodes, int maxDepth, int maxChars) {
    AutomationElement live = AutomationElement.FromHandle(new IntPtr(hwnd));
    CacheRequest one = Request(TreeScope.Element);
    AutomationElement root;
    bool cached = true;
    try { root = live.GetUpdatedCache(Request(TreeScope.Subtree)); }
    catch { cached = false; root = live.GetUpdatedCache(one); }
    How = cached ? "subtree" : "walk";
    Seq++;
    Hashtable els = new Hashtable();
    StringBuilder b = new StringBuilder(65536);
    int nodes = 0, chars = 0, walked = 0;
    bool truncated = false, password = false;
    int nodesOver = 0, charsOver = 0;
    if (cached) Over(root, maxNodes, maxDepth, maxChars, out nodesOver, out charsOver);
    Stack<KeyValuePair<AutomationElement, int>> stack = new Stack<KeyValuePair<AutomationElement, int>>();
    stack.Push(new KeyValuePair<AutomationElement, int>(root, 0));
    while (stack.Count > 0) {
      if (nodes >= maxNodes || chars >= maxChars) { truncated = true; break; }
      KeyValuePair<AutomationElement, int> item = stack.Pop();
      AutomationElement e = item.Key;
      int depth = item.Value;
      walked++;
      bool offscreen = Is(e, AutomationElement.IsOffscreenProperty);
      // Never listed, and nothing under it either.
      if (Is(e, AutomationElement.IsPasswordProperty)) { if (!offscreen) password = true; continue; }
      string name = Str(e, AutomationElement.NameProperty);
      if ((nodesOver >= 0 || charsOver >= 0) && cached && name != "" && PlainText(e)) {
        nodesOver--; charsOver -= Math.Min(20000, name.Length); truncated = true;
        continue;
      }
      string value = Cached(e, ValuePattern.ValueProperty) as string;
      string cls = Str(e, AutomationElement.ClassNameProperty);
      bool focusable = Is(e, AutomationElement.IsKeyboardFocusableProperty);
      ControlType ct = Cached(e, AutomationElement.ControlTypeProperty) as ControlType;
      string type = ct == null ? "Custom" : ct.ProgrammaticName.Replace("ControlType.", "");
      if (type != "Edit" && System.Text.RegularExpressions.Regex.IsMatch(cls, @"(?i)^(?:Rich)?Edit(?:\d+.*)?$|WindowsForms\d*\.EDIT")) { type = "Edit"; focusable = true; }
      if (name != "" || !string.IsNullOrEmpty(value) || focusable || type == "Edit") {
        if (name.Length > 20000) { name = name.Substring(0, 20000); truncated = true; }
        if (value != null && value.Length > 20000) { value = value.Substring(0, 20000); truncated = true; }
        string id = "n" + nodes;
        els[id] = e;
        chars += name.Length + (value == null ? 0 : value.Length);
        if (nodes > 0) b.Append(',');
        b.Append("{\"id\":\"").Append(id).Append('"');
        Field(b, "type", type); Field(b, "name", name); Field(b, "automationId", Str(e, AutomationElement.AutomationIdProperty)); Field(b, "className", cls);
        Rect(b, e);
        Field(b, "focusable", focusable); Field(b, "enabled", Is(e, AutomationElement.IsEnabledProperty)); Field(b, "offscreen", offscreen);
        b.Append(",\"depth\":").Append(depth);
        bool any = false;
        foreach (KeyValuePair<string, AutomationProperty> p in Patterns) {
          if (!Is(e, p.Value)) continue;
          b.Append(any ? ",\"" : ",\"patterns\":[\"").Append(p.Key).Append('"');
          any = true;
        }
        if (any) b.Append(']');
        if (value != null) Field(b, "value", value);
        object ro = Cached(e, ValuePattern.IsReadOnlyProperty); if (ro is bool) Field(b, "readOnly", (bool)ro);
        object sel = Cached(e, SelectionItemPattern.IsSelectedProperty); if (sel is bool) Field(b, "selected", (bool)sel);
        object tog = Cached(e, TogglePattern.ToggleStateProperty); if (tog is ToggleState) Field(b, "toggled", (ToggleState)tog == ToggleState.On);
        object exp = Cached(e, ExpandCollapsePattern.ExpandCollapseStateProperty);
        if (exp is ExpandCollapseState && (ExpandCollapseState)exp != ExpandCollapseState.LeafNode) Field(b, "expanded", (ExpandCollapseState)exp != ExpandCollapseState.Collapsed);
        b.Append('}');
        nodes++;
      }
      List<AutomationElement> kids = Children(e, cached, one);
      if (depth < maxDepth) { for (int i = kids.Count - 1; i >= 0; i--) stack.Push(new KeyValuePair<AutomationElement, int>(kids[i], depth + 1)); }
      else if (kids.Count > 0) truncated = true;
    }
    Els = els;
    StringBuilder o = new StringBuilder(b.Length + 300);
    o.Append("{\"seq\":").Append(Seq).Append(",\"hwnd\":").Append(hwnd.ToString(CultureInfo.InvariantCulture));
    Field(o, "title", Str(root, AutomationElement.NameProperty));
    Rect(o, root);
    Field(o, "truncated", truncated); Field(o, "passwordField", password);
    o.Append(",\"walked\":").Append(walked).Append(",\"nodes\":[").Append(b).Append("]}");
    return o.ToString();
  }
}

public class TopWindow { public long Hwnd; public int Pid; public string Title; public string ClassName; public int[] Rect; public bool Minimized; }

public static class Veil {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct PLACEMENT { public int length, flags, showCmd, minX, minY, maxX, maxY; public RECT normal; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESSENTRY32 {
    public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref PLACEMENT p);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetStyle(IntPtr h, int index);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] static extern int SetStyle(IntPtr h, int index, int v);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr s, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr s, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  const int EXSTYLE = -20, LAYERED = 0x80000, TRANSPARENT = 0x20, TOOLWINDOW = 0x80, APPWINDOW = 0x40000, TOPMOST = 8;
  /// How long a veiled window has to stay in front before it counts as opened by the user (an app can raise itself for a moment).
  const int USER_OPENED_MS = 1500;
  /// Not 0: Windows draws nothing of a window that is fully transparent, and an app that waits for its first picture then waits for ever
  /// (Freebuff stayed on "Loading", lists did not open). 1 of 255 cannot be seen.
  const byte UNSEEN = 1;

  class Entry { public int Style; public int Pid; public bool WasMinimized; public DateTime? FrontSince; /* in front on purpose, for a send */ public bool Held; /* the user's own window, veiled only for that send */ public bool Borrowed; /* above the others, unseen, so that its page keeps drawing */ public bool Lifted; }
  static readonly Dictionary<IntPtr, Entry> veiled = new Dictionary<IntPtr, Entry>();
  /// One started program and every process it started since (a launcher that has ended keeps its children here).
  class Launch { public HashSet<int> Pids = new HashSet<int>(); /* the names of its programs, and when one of them last got a console */ public HashSet<int> Named = new HashSet<int>(); public HashSet<string> Names = new HashSet<string>(StringComparer.OrdinalIgnoreCase); public DateTime ConsoleAt = DateTime.MinValue; public DateTime From, To; /* the user opened its window: it is theirs now */ public bool Taken; }
  static readonly List<Launch> launches = new List<Launch>();
  static DateTime until = DateTime.MinValue;
  static IntPtr userWindow = IntPtr.Zero;
  /// When the harness itself last pressed keys or moved the focus (its own key presses count as input to Windows too).
  static DateTime ownKeyAt = DateTime.MinValue;
  /// A window of a started program is never "the user's window", even when it has just put itself in front.
  static bool IsStarted(IntPtr h) { if (veiled.ContainsKey(h)) return true; int pid = PidOf(h); return launches.Exists(delegate(Launch l) { return !l.Taken && l.Pids.Contains(pid); }); }
  static void NoteUser(IntPtr front) { if (front != IntPtr.Zero && !IsStarted(front)) userWindow = front; }
  /// The user touched keyboard or mouse a moment ago (and it was not the harness).
  static bool UserActive() { DateTime at = DateTime.UtcNow.AddMilliseconds(-Win.IdleMs()); return (DateTime.UtcNow - at).TotalMilliseconds < 1200 && at > ownKeyAt.AddMilliseconds(120); }
  static Thread watcher;
  /// Windows looked at once already; only a new one is worth asking which program it belongs to.
  static Dictionary<IntPtr, DateTime> looked = new Dictionary<IntPtr, DateTime>();
  /// How long a new window is looked at again: the program it belongs to may only just have been started.
  const int LOOK_MS = 1500;
  /// The program a console program is shown in when it brings no window of its own (Windows 11's default): not one of the started programs,
  /// but the window is theirs.
  const string TERMINAL = "CASCADIA_HOSTING_WINDOW_CLASS";
  const int CONSOLE_MS = 5000;
  static readonly object gate = new object();
  static string keepFile = "";

  /// Undoes what a driver that was stopped by force left behind, and from now on writes down which windows are veiled.
  public static void Keep(string file) {
    lock (gate) {
      try {
        if (System.IO.File.Exists(file)) {
          foreach (string line in System.IO.File.ReadAllLines(file)) {
            string[] f = line.Split(' ');
            long h; int pid, style, owner;
            if (f.Length != 4 || !long.TryParse(f[0], out h) || !int.TryParse(f[1], out pid) || !int.TryParse(f[2], out style) || !int.TryParse(f[3], out owner)) continue;
            // Still in use by another driver that is running.
            if (Alive(owner)) continue;
            IntPtr w = new IntPtr(h);
            if (IsWindow(w) && PidOf(w) == pid) { Entry e = new Entry(); e.Style = style; e.Lifted = (GetStyle(w, EXSTYLE) & TOPMOST) != 0 && (style & TOPMOST) == 0; Uncover(w, e, true); }
          }
        }
      } catch { }
      keepFile = file;
    }
  }
  static bool Alive(int pid) { try { using (System.Diagnostics.Process p = System.Diagnostics.Process.GetProcessById(pid)) return p.ProcessName.ToLowerInvariant() == "powershell" && !p.HasExited; } catch { return false; } }
  static void Save() {
    if (keepFile == "") return;
    try {
      int me = System.Diagnostics.Process.GetCurrentProcess().Id;
      List<string> lines = new List<string>();
      if (System.IO.File.Exists(keepFile)) foreach (string l in System.IO.File.ReadAllLines(keepFile)) { string[] f = l.Split(' '); int o; if (f.Length == 4 && int.TryParse(f[3], out o) && o != me && Alive(o)) lines.Add(l); }
      foreach (KeyValuePair<IntPtr, Entry> v in veiled) lines.Add(v.Key.ToInt64() + " " + v.Value.Pid + " " + v.Value.Style + " " + me);
      System.IO.File.WriteAllLines(keepFile, lines.ToArray());
    } catch { }
  }

  /// Every process: pid -> (parent, name).
  public static Dictionary<int, KeyValuePair<int, string>> Processes() {
    Dictionary<int, KeyValuePair<int, string>> all = new Dictionary<int, KeyValuePair<int, string>>();
    IntPtr s = CreateToolhelp32Snapshot(2, 0);
    if (s == new IntPtr(-1)) return all;
    try {
      PROCESSENTRY32 e = new PROCESSENTRY32();
      e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (Process32FirstW(s, ref e)) do { all[(int)e.th32ProcessID] = new KeyValuePair<int, string>((int)e.th32ParentProcessID, e.szExeFile); } while (Process32NextW(s, ref e));
    } finally { CloseHandle(s); }
    return all;
  }
  public static HashSet<int> Family(IEnumerable<int> of) { return Family(of, Processes()); }
  static HashSet<int> Family(IEnumerable<int> of, Dictionary<int, KeyValuePair<int, string>> all) {
    HashSet<int> ids = new HashSet<int>(of);
    bool added = true;
    while (added) { added = false; foreach (KeyValuePair<int, KeyValuePair<int, string>> p in all) if (ids.Contains(p.Value.Key) && ids.Add(p.Key)) added = true; }
    return ids;
  }
  static int PidOf(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return (int)p; }

  /// The shown windows of the given processes, front to back; a minimised one counts (with the size it opens to).
  public static List<TopWindow> Windows(int[] pids) {
    HashSet<int> set = new HashSet<int>(pids);
    List<TopWindow> list = new List<TopWindow>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int pid = PidOf(h);
      if (!set.Contains(pid) || !IsWindowVisible(h)) return true;
      int cloaked;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      RECT r;
      bool min = IsIconic(h);
      if (min) { PLACEMENT p = new PLACEMENT(); p.length = Marshal.SizeOf(typeof(PLACEMENT)); GetWindowPlacement(h, ref p); r = p.normal; } else GetWindowRect(h, out r);
      if (r.R - r.L < 2 || r.B - r.T < 2) return true;
      StringBuilder t = new StringBuilder(512), c = new StringBuilder(256);
      GetWindowText(h, t, 512); GetClassName(h, c, 256);
      TopWindow w = new TopWindow(); w.Hwnd = h.ToInt64(); w.Pid = pid; w.Title = t.ToString(); w.ClassName = c.ToString(); w.Rect = new int[] { r.L, r.T, r.R, r.B }; w.Minimized = min;
      list.Add(w);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  static string ClassOf(IntPtr h) { StringBuilder c = new StringBuilder(256); GetClassName(h, c, 256); return c.ToString(); }
  /// Follows what the started programs have started since. After the start itself, numbers of ended programs are dropped (Windows gives them out again).
  static HashSet<int> Sweep() {
    Dictionary<int, KeyValuePair<int, string>> all = Processes();
    HashSet<int> family = new HashSet<int>();
    DateTime now = DateTime.UtcNow;
    foreach (Launch l in launches) {
      if (l.Taken) continue;
      if (l.To < now) { if (!VeiledBy(l)) continue; l.Pids.RemoveWhere(delegate(int id) { return !all.ContainsKey(id); }); l.To = now; }
      foreach (int id in Family(l.Pids, all)) {
        l.Pids.Add(id);
        if (!l.Named.Add(id)) continue;
        KeyValuePair<int, string> p;
        if (!all.TryGetValue(id, out p)) continue;
        string n = p.Value.ToLowerInvariant();
        l.Names.Add(n);
        if (n == "conhost.exe" || n == "openconsole.exe") l.ConsoleAt = now;
      }
      family.UnionWith(l.Pids);
    }
    return family;
  }
  static bool VeiledBy(Launch l) { foreach (Entry e in veiled.Values) if (l.Pids.Contains(e.Pid)) return true; return false; }
  /// A terminal window that has just appeared for a program of ours: named after it, or shown right after one of ours got a console while
  /// the user did nothing. One the user opened is never touched.
  static bool OurTerminal(IntPtr h) {
    if (ClassOf(h) != TERMINAL) return false;
    StringBuilder t = new StringBuilder(512); GetWindowText(h, t, 512);
    string title = t.ToString().ToLowerInvariant();
    foreach (Launch l in launches) {
      if (l.Taken || (DateTime.UtcNow - l.ConsoleAt).TotalMilliseconds > CONSOLE_MS) continue;
      if (!UserActive()) return true;
      foreach (string n in l.Names) if (n != "conhost.exe" && title.EndsWith("\\" + n)) return true;
    }
    return false;
  }

  static void Cover(IntPtr h, int pid, bool wasMinimized) {
    int style = GetStyle(h, EXSTYLE);
    Entry e = new Entry(); e.Style = style; e.Pid = pid; e.WasMinimized = wasMinimized;
    veiled[h] = e;
    Save();
    SetStyle(h, EXSTYLE, style | LAYERED | TRANSPARENT);
    SetLayeredWindowAttributes(h, 0, UNSEEN, 2);
    // Below every other window, neither moved nor activated.
    SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0013);
  }
  static void Uncover(IntPtr h, Entry e, bool minimize) {
    if (!IsWindow(h)) return;
    if (e.Lifted) SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0013);
    if (minimize) ShowWindow(h, 7);
    SetLayeredWindowAttributes(h, 0, 255, 2);
    SetStyle(h, EXSTYLE, e.Style);
  }
  static void GiveBack(IntPtr to) {
    if (to == IntPtr.Zero || !IsWindow(to)) return;
    uint d;
    uint front = GetWindowThreadProcessId(GetForegroundWindow(), out d), me = GetCurrentThreadId();
    bool joined = front != 0 && front != me && AttachThreadInput(me, front, true);
    SetForegroundWindow(to);
    if (joined) AttachThreadInput(me, front, false);
  }

  /// From now on, and for `ms`, every window these programs show is veiled as it appears and never keeps the focus.
  public static int Start(int[] pids, int ms, long restore) {
    lock (gate) {
      until = DateTime.UtcNow.AddMilliseconds(ms);
      Launch known = launches.Find(delegate(Launch l) { return l.Pids.Overlaps(pids); });
      if (known == null) { known = new Launch(); known.From = DateTime.UtcNow.AddSeconds(-5); launches.Add(known); }
      known.Pids.UnionWith(pids);
      known.To = until;
      if (restore != 0) NoteUser(new IntPtr(restore));
      if (watcher == null || !watcher.IsAlive) {
        // What is open already is not theirs, except their own.
        looked.Clear();
        EnumWindows(delegate(IntPtr h, IntPtr l) { if (IsWindowVisible(h) && !known.Pids.Contains(PidOf(h))) looked[h] = DateTime.MinValue; return true; }, IntPtr.Zero);
        watcher = new Thread(Watch); watcher.IsBackground = true; watcher.Start();
      }
      return veiled.Count;
    }
  }

  /// What came of a started program: whether the user has taken it over, and which processes it started that still run ("pid name").
  public static string[] Started(int pid, out bool taken) {
    lock (gate) {
      taken = false;
      List<string> left = new List<string>();
      Dictionary<int, KeyValuePair<int, string>> all = Processes();
      foreach (Launch l in launches) {
        if (!l.Pids.Contains(pid)) continue;
        taken = taken || l.Taken;
        foreach (int id in l.Pids) {
          if (id == pid || !all.ContainsKey(id)) continue;
          // A number that was given to another program since is not one of them.
          try { using (System.Diagnostics.Process p = System.Diagnostics.Process.GetProcessById(id)) { DateTime at = p.StartTime.ToUniversalTime(); if (at < l.From || at > l.To) continue; } } catch { continue; }
          left.Add(id + " " + all[id].Value);
        }
      }
      return left.ToArray();
    }
  }

  static void Watch() {
    HashSet<int> family = new HashSet<int>();
    DateTime familyAt = DateTime.MinValue;
    while (true) {
      bool busy;
      lock (gate) {
        busy = DateTime.UtcNow < until;
        if (!busy && veiled.Count == 0) { watcher = null; return; }
        if (launches.Count > 0) {
          // While starting: all the time. Later only when a window has appeared (a program the app starts for an answer, its console, a pop-up).
          List<IntPtr> fresh = new List<IntPtr>();
          DateTime now = DateTime.UtcNow;
          EnumWindows(delegate(IntPtr h, IntPtr l) {
            if (!IsWindowVisible(h)) { looked.Remove(h); return true; }
            if (veiled.ContainsKey(h)) return true;
            DateTime at;
            if (!looked.TryGetValue(h, out at)) { looked[h] = now; fresh.Add(h); }
            else if ((now - at).TotalMilliseconds < LOOK_MS) fresh.Add(h);
            return true;
          }, IntPtr.Zero);
          double since = (DateTime.UtcNow - familyAt).TotalMilliseconds;
          if (since > (busy ? 100 : 2000) || (fresh.Count > 0 && since > 30)) { family = Sweep(); familyAt = DateTime.UtcNow; }
          foreach (IntPtr h in fresh) {
            int pid = PidOf(h);
            if (family.Contains(pid) || OurTerminal(h)) Cover(h, pid, false);
          }
        }
        IntPtr front = GetForegroundWindow();
        NoteUser(front);
        List<IntPtr> gone = new List<IntPtr>();
        foreach (KeyValuePair<IntPtr, Entry> v in veiled) {
          if (!IsWindow(v.Key)) { gone.Add(v.Key); continue; }
          if (v.Key != front || v.Value.Held) { v.Value.FrontSince = null; continue; }
          if (busy) { GiveBack(userWindow); continue; }
          // It put itself in front while the user did nothing: back below. The user opened it (its icon, Alt+Tab): theirs to see from now on.
          if (v.Value.FrontSince == null) { if (!UserActive()) { GiveBack(userWindow); continue; } v.Value.FrontSince = DateTime.UtcNow; }
          else if ((DateTime.UtcNow - v.Value.FrontSince.Value).TotalMilliseconds >= USER_OPENED_MS) {
            Uncover(v.Key, v.Value, false);
            gone.Add(v.Key);
            foreach (Launch l in launches) if (l.Pids.Contains(v.Value.Pid)) l.Taken = true;
          }
        }
        foreach (IntPtr h in gone) veiled.Remove(h);
        if (gone.Count > 0) Save();
      }
      Thread.Sleep(busy ? 12 : 30);
    }
  }

  /// A minimised window shows nothing to read: it is opened veiled, without taking the focus, and put back by Release.
  public static bool Borrow(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    lock (gate) {
      if (!IsWindow(h) || !IsIconic(h)) return false;
      if (!veiled.ContainsKey(h)) Cover(h, PidOf(h), true);
      ShowWindow(h, 4);
      SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0013);
      if (watcher == null || !watcher.IsAlive) { watcher = new Thread(Watch); watcher.IsBackground = true; watcher.Start(); }
      return true;
    }
  }
  /// A window of a program the harness started, still out of sight and not taken over by the user.
  public static bool IsOwn(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    lock (gate) {
      Entry e;
      if (!veiled.TryGetValue(h, out e) || e.Borrowed || e.WasMinimized) return false;
      return launches.Exists(delegate(Launch l) { return !l.Taken && l.Pids.Contains(e.Pid); });
    }
  }
  /// Before a window has to come to the front (a send that only works there): it stays out of sight while it does.
  public static bool Hold(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    lock (gate) {
      if (!IsWindow(h)) return false;
      NoteUser(GetForegroundWindow());
      if (!veiled.ContainsKey(h)) { Cover(h, PidOf(h), false); veiled[h].Borrowed = true; }
      veiled[h].Held = true;
      return true;
    }
  }
  /// After it: the user's window is in front again, and this one lies below the others, looking as it did.
  public static bool Let(long hwnd, long restore) {
    IntPtr h = new IntPtr(hwnd);
    lock (gate) {
      ownKeyAt = DateTime.UtcNow;
      IntPtr to = new IntPtr(restore);
      if (to == IntPtr.Zero || to == h || !IsWindow(to) || IsStarted(to)) to = userWindow;
      if (PidOf(GetForegroundWindow()) == PidOf(h)) GiveBack(to);
      Entry e;
      if (!veiled.TryGetValue(h, out e)) return false;
      SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0013);
      e.Held = false;
      if (e.Borrowed) { Uncover(h, e, false); veiled.Remove(h); Save(); }
      return true;
    }
  }
  /// A page that other windows cover whole stops drawing (Chromium), so nothing done in it shows. While it is worked in, the window lies above
  /// the others: unseen, letting every click through, and without the focus.
  public static bool Lift(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    lock (gate) {
      if (!IsWindow(h) || IsIconic(h) || veiled.ContainsKey(h)) return false;
      Cover(h, PidOf(h), false);
      Entry e = veiled[h]; e.Borrowed = true; e.Held = true; e.Lifted = (e.Style & TOPMOST) == 0;
      SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0013);
      return true;
    }
  }
  /// After it. `shown`: the user has gone to the window, which is theirs to see at once; otherwise it lies below the others again.
  public static bool Lower(long hwnd, bool shown) {
    IntPtr h = new IntPtr(hwnd);
    lock (gate) {
      Entry e;
      if (!veiled.TryGetValue(h, out e) || !e.Held || !e.Borrowed) return false;
      if (shown && e.Lifted) { SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0013); e.Lifted = false; }
      Uncover(h, e, false); veiled.Remove(h); Save();
      return true;
    }
  }
  /// Minimises the borrowed windows again and takes their veil off. `all`: also the veil of started programs, which are left minimised.
  public static int Release(bool all) {
    lock (gate) {
      List<IntPtr> done = new List<IntPtr>();
      foreach (KeyValuePair<IntPtr, Entry> v in veiled) if (all || v.Value.WasMinimized) { Uncover(v.Key, v.Value, !v.Value.Borrowed); done.Add(v.Key); }
      foreach (IntPtr h in done) veiled.Remove(h);
      if (done.Count > 0) Save();
      if (all) { until = DateTime.MinValue; launches.Clear(); looked.Clear(); }
      return done.Count;
    }
  }
  public static int Count() { lock (gate) { return veiled.Count; } }
}

/// Plain user32 calls the script uses.
/// An app of the user's that is worked in behind other windows can bring itself forward, also seconds later: the window the user was in gets
/// the front back at once. An app the user goes to (a click on it or on the taskbar, Alt+Tab, the Windows key) is left in front.
public static class Behind {
  [StructLayout(LayoutKind.Sequential)] struct PT { public int X, Y; }
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out PT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  /// How long after a click or key of the user's an app can take to come forward because of it.
  const int CHOSEN_MS = 1500;
  static readonly object gate = new object();
  static int target;
  static IntPtr user = IntPtr.Zero;
  static DateTime until = DateTime.MinValue, chosenAt = DateTime.MinValue;
  static Thread watcher;
  static int returned;
  /// The window that lies unseen above the others while it is worked in.
  static long lifted;
  /// An editor takes a text only while it has the focus: for that moment the lifted window (unseen) may keep it, once the user has paused.
  static DateTime leaveUntil = DateTime.MinValue;
  public static bool Leave(int ms) { lock (gate) { if (lifted == 0) return false; leaveUntil = DateTime.UtcNow.AddMilliseconds(ms); return true; } }
  static DateTime keyAt = DateTime.MinValue;
  /// How long the user has pressed no key and no mouse button (moving the mouse disturbs nothing). Known while a window is watched.
  public static double KeyIdle() { return (DateTime.UtcNow - keyAt).TotalMilliseconds; }
  public static void Resume() { lock (gate) { leaveUntil = DateTime.MinValue; } }
  public static bool IsLifted(long hwnd) { lock (gate) { return lifted != 0 && lifted == hwnd; } }
  public static bool Lift(int pid, long hwnd, long userWindow) {
    if (!Veil.Lift(hwnd)) return false;
    Watch(pid, userWindow, 0);
    lock (gate) { lifted = hwnd; }
    return true;
  }
  public static bool Lower(long hwnd, int ms) {
    lock (gate) { if (lifted == hwnd) lifted = 0; DateTime t = DateTime.UtcNow.AddMilliseconds(ms); if (t > until && watcher != null) until = t; }
    return Veil.Lower(hwnd, false);
  }
  static int PidOf(IntPtr h) { uint p; Win.GetWindowThreadProcessId(h, out p); return (int)p; }
  static bool Down(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }
  static bool Choosing(int pid) {
    if (Down(0x12) || Down(0x5B) || Down(0x5C)) return true;
    if (!Down(1) && !Down(2)) return false;
    PT p; if (!GetCursorPos(out p)) return false;
    IntPtr top = GetAncestor(WindowFromPoint(p), 2);
    if (PidOf(top) == pid) return true;
    StringBuilder c = new StringBuilder(128); GetClassName(top, c, 128);
    string name = c.ToString();
    return name.IndexOf("TrayWnd") >= 0 || name.IndexOf("TaskList") >= 0 || name.IndexOf("Xaml") >= 0 || name.IndexOf("CoreWindow") >= 0 || name.IndexOf("NotifyIcon") >= 0;
  }
  public static void Watch(int pid, long userWindow, int ms) {
    lock (gate) {
      if (pid != target) { target = pid; chosenAt = DateTime.MinValue; }
      user = new IntPtr(userWindow);
      until = DateTime.UtcNow.AddMilliseconds(Math.Max(ms, 3000));
      if (watcher != null && watcher.IsAlive) return;
      watcher = new Thread(Run); watcher.IsBackground = true; watcher.Start();
    }
  }
  /// How often a window was given the front back.
  public static int Returned() { lock (gate) { return returned; } }
  static void Run() {
    while (true) {
      try {
        lock (gate) {
          if (DateTime.UtcNow > until && lifted == 0) { watcher = null; return; }
          if (Choosing(target)) chosenAt = DateTime.UtcNow;
          for (int k = 1; k < 255; k++) if (Down(k)) { keyAt = DateTime.UtcNow; break; }
          IntPtr front = Win.GetForegroundWindow();
          int pid = front == IntPtr.Zero ? 0 : PidOf(front);
          if (pid != 0 && pid != target) user = front;
          else if (pid == target) {
            if ((DateTime.UtcNow - chosenAt).TotalMilliseconds < CHOSEN_MS) { if (lifted != 0) Veil.Lower(lifted, true); lifted = 0; until = DateTime.MinValue; watcher = null; return; }
            // The user goes on typing or clicking: their window has the focus again at once.
            bool leave = DateTime.UtcNow < leaveUntil && KeyIdle() > 60;
            if (!leave && IsWindow(user) && !Win.IsIconic(user)) {
              Front(user, front);
              if (Win.GetForegroundWindow() == user) { returned++; if (lifted == 0) Win.SetWindowPos(front, new IntPtr(1), 0, 0, 0, 0, 0x0013); }
            }
          }
        }
      } catch { }
      Thread.Sleep(25);
    }
  }
  static void Front(IntPtr h, IntPtr now) {
    uint p; uint thread = Win.GetWindowThreadProcessId(now, out p), me = Win.GetCurrentThreadId();
    bool joined = thread != 0 && thread != me && Win.AttachThreadInput(me, thread, true);
    try { Win.BringWindowToTop(h); Win.SetForegroundWindow(h); } finally { if (joined) Win.AttachThreadInput(me, thread, false); }
  }
}

public static class Win {
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUT { public uint cbSize, dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUT i);
  /// How long the user has not touched the keyboard or the mouse.
  public static int IdleMs() { LASTINPUT i = new LASTINPUT(); i.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUT)); return GetLastInputInfo(ref i) ? unchecked((int)((uint)Environment.TickCount - i.dwTime)) : int.MaxValue; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")] public static extern IntPtr SendText(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  /// Every position in real pixels, as UI Automation reports them: without it a scaled screen (125 %, 150 %) puts clicks and captures elsewhere.
  [DllImport("user32.dll", EntryPoint = "SetThreadDpiAwarenessContext")] static extern IntPtr SetThreadDpi(IntPtr context);
  public static void RealPixels() { try { if (SetThreadDpi(new IntPtr(-4)) == IntPtr.Zero) SetThreadDpi(new IntPtr(-3)); } catch { } }
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  // A real left click at one point, moving the cursor only for the moment of the click and putting it
  // back afterwards. Coordinates are real pixels, like the UIA rectangles (RealPixels).
  public static void Click(int x, int y) {
    POINT was; GetCursorPos(out was);
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(30);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    SetCursorPos(was.X, was.Y);
  }
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetClassNameW")] private static extern int ClassNameOf(IntPtr h, StringBuilder s, int max);
  static void PostKey(IntPtr page, int key, int scan) {
    PostMessage(page, 0x0100, new IntPtr(key), new IntPtr((scan << 16) | 1));
    PostMessage(page, 0x0102, new IntPtr(key), new IntPtr((scan << 16) | 1));
    PostMessage(page, 0x0101, new IntPtr(key), new IntPtr(unchecked((int)0xC0000001) | (scan << 16)));
  }
  /// Some web pages notice text that was put into their box only at the next key. A space and a Backspace, sent as messages to
  /// the app's own page: the text stays the same, and the app stays behind the user's windows.
  public static bool NudgePage(IntPtr top) {
    IntPtr page = IntPtr.Zero;
    EnumChildWindows(top, (h, x) => {
      StringBuilder s = new StringBuilder(64); ClassNameOf(h, s, 64);
      if (s.ToString() == "Chrome_RenderWidgetHostHWND") { page = h; return false; }
      return true;
    }, IntPtr.Zero);
    if (page == IntPtr.Zero) return false;
    bool behind = GetForegroundWindow() != top;
    if (behind) { PostMessage(top, 0x0006, new IntPtr(1), IntPtr.Zero); PostMessage(page, 0x0007, IntPtr.Zero, IntPtr.Zero); System.Threading.Thread.Sleep(100); }
    PostKey(page, 0x20, 0x39);
    System.Threading.Thread.Sleep(80);
    PostKey(page, 0x08, 0x0E);
    System.Threading.Thread.Sleep(120);
    if (behind) { PostMessage(page, 0x0008, IntPtr.Zero, IntPtr.Zero); PostMessage(top, 0x0006, IntPtr.Zero, IntPtr.Zero); }
    return true;
  }
  private delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static System.Collections.Generic.List<IntPtr> Children(IntPtr parent) {
    var l = new System.Collections.Generic.List<IntPtr>();
    EnumChildWindows(parent, (h, x) => { l.Add(h); return l.Count < 200; }, IntPtr.Zero);
    return l;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  public static uint Key(ushort vk, bool up) {
    INPUT[] a = new INPUT[1];
    a[0].type = 1;
    a[0].u.ki.wVk = vk;
    a[0].u.ki.dwFlags = up ? 2u : 0u;
    return SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }
}
