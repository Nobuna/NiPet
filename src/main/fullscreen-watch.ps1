# Fullscreen watcher for DeskPet.
#
# Electron has no API for "what window is in the foreground" -- only for its own
# windows. The pet's whole point is to stay on top, so it also covers fullscreen
# video / games, which is exactly when it should get out of the way.
#
# This script is spawned ONCE by main.js and runs a tight loop, printing a line
# only when the state flips:
#
#     FS 1     a foreground window covers its monitor  -> hide the pet
#     FS 0     nothing fullscreen                      -> show it again
#
# The pet's own window is looked THROUGH: a topmost window that gets re-shown can
# grab the foreground, and judging by it ("a 340x412 window is not fullscreen")
# would un-hide the pet in front of the fullscreen app and then never hide it
# again. That is exactly the bug reported after alt-tabbing back into a game.
# So when the foreground is us, the last real app window is used instead --
# it is still the thing the user is looking at, just behind our overlay.
#
# Why a resident script instead of polling from Node: calling out to PowerShell
# every second would cost a process spawn per tick. One long-lived process with
# a 1.2 s sleep in it costs ~0 CPU.
#
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less files as ANSI,
# so any Chinese comment here would be mojibake. Keep it English.

param(
    [string]$PetHwnd = "0",
    [string]$Debug = "0"
)

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class FsWatch
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int L, T, R, B; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MONITORINFO
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO mi);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);

    const uint MONITOR_DEFAULTTONEAREST = 2;
    // Windows rounds fullscreen rects by a pixel here and there, and some games
    // leave a thin border. A few pixels of slack is still far away from
    // "maximised" (which stops a whole taskbar short).
    const int TOL = 6;

    // Our own window, set from -PetHwnd. IntPtr.Zero = no filtering.
    public static IntPtr Pet = IntPtr.Zero;

    // Last foreground window that was NOT us. Used when the pet happens to hold
    // the foreground: we look through it at whatever the user was actually using.
    static IntPtr lastOther = IntPtr.Zero;

    static bool MonitorOf(IntPtr h, out RECT mon)
    {
        mon = new RECT();
        IntPtr m = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
        MONITORINFO mi = new MONITORINFO();
        mi.cbSize = Marshal.SizeOf(mi);
        if (!GetMonitorInfo(m, ref mi)) return false;
        mon = mi.rcMonitor;
        return true;
    }

    static IntPtr Resolve(IntPtr fg)
    {
        if (Pet == IntPtr.Zero) return fg;
        if (fg == Pet)
        {
            // Focus landed on the pet (topmost windows can grab it on show).
            // Judge by the last real app instead of by ourselves.
            return lastOther;
        }
        lastOther = fg;
        return fg;
    }

    // 1 = fullscreen, 0 = not
    public static int Check()
    {
        IntPtr h = Resolve(GetForegroundWindow());
        if (h == IntPtr.Zero) return 0;
        if (h == GetShellWindow() || h == GetDesktopWindow()) return 0;

        RECT r;
        if (!GetWindowRect(h, out r)) return 0;

        RECT s;
        if (!MonitorOf(h, out s)) return 0;

        // A maximised window is NOT fullscreen: its rect stops above the taskbar,
        // so it never matches the monitor and the pet keeps standing there.
        bool covers = r.L <= s.L + TOL && r.T <= s.T + TOL &&
                      r.R >= s.R - TOL && r.B >= s.B - TOL;
        return covers ? 1 : 0;
    }

    // Human-readable snapshot, only used by --fsdbg.
    public static string Dbg()
    {
        IntPtr raw = GetForegroundWindow();
        IntPtr h = Resolve(raw);
        if (h == IntPtr.Zero) return "fg=none";

        int len = GetWindowTextLength(h);
        StringBuilder sb = new StringBuilder(len + 2);
        GetWindowText(h, sb, sb.Capacity);

        RECT r;
        if (!GetWindowRect(h, out r)) { r.L = r.T = r.R = r.B = 0; }
        RECT s;
        if (!MonitorOf(h, out s)) { s.L = s.T = s.R = s.B = 0; }

        string who;
        if (Pet != IntPtr.Zero && raw == Pet) who = "PET->(look through)";
        else if (Pet != IntPtr.Zero && h == Pet) who = "PET";
        else who = "other";

        return who + " title='" + sb.ToString() + "'" +
               " win=" + r.L + "," + r.T + "," + r.R + "," + r.B +
               " mon=" + s.L + "," + s.T + "," + s.R + "," + s.B;
    }
}
'@ -Language CSharp -ErrorAction Stop

if ($PetHwnd -and $PetHwnd -ne "0") {
    try { [FsWatch]::Pet = [IntPtr]([long]$PetHwnd) } catch { }
}

$verbose = ($Debug -eq "1")
$last = -2
while ($true) {
    $v = 0
    try { $v = [FsWatch]::Check() } catch { $v = 0 }

    if ($v -ne $last) {
        Write-Output ("FS " + $v)
        if ($verbose) {
            try { Write-Output ("DBG " + [FsWatch]::Dbg()) } catch { }
        }
        [Console]::Out.Flush()
        $last = $v
    } elseif ($verbose -and $v -ge 0) {
        try { Write-Output ("DBG " + [FsWatch]::Dbg()) } catch { }
        [Console]::Out.Flush()
    }
    Start-Sleep -Milliseconds 1200
}
