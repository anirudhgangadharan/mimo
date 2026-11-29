using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace KinematicsTracker
{
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT
    {
        public int X;
        public int Y;
    }

    public struct ScrollSample
    {
        public double TimeMs;
        public int AbsUnits;
    }

    public struct TrailPoint
    {
        public int X;
        public int Y;
        public double Speed;
    }

    public struct KeyEventItem
    {
        public string EventType; // DOWN or UP
        public int VkCode;
        public double TimestampMs;
        public double DwellMs;
        public double FlightMs;
    }

    public class SampleRecord
    {
        public string IsoTimestamp;
        public double ElapsedMs;
        public int MouseX;
        public int MouseY;
        public double MouseVx;
        public double MouseVy;
        public double MouseSpeed;
        public double MouseAx;
        public double MouseAy;
        public double MouseAcc;
        public int MouseButtons; // bitmask: 1=Left, 2=Right, 4=Middle
        public string KeyEventType; // NONE, DOWN, UP
        public int KeyCode;
        public double DwellTimeMs;
        public double FlightTimeMs;
        public int ClickEvents; // bitmask of click-downs in this tick: 1=Left, 2=Right, 4=Middle
        public long TotalClicks;
        public double ClickRateCps;
        public int ScrollDelta;
        public double ScrollSpeed;
        public double MouseJerk;
        public string KeyEventElapsedMs;

        public string ToCsvRow()
        {
            return string.Format(CultureInfo.InvariantCulture,
                "{0},{1:F2},{2},{3},{4:F2},{5:F2},{6:F2},{7:F2},{8:F2},{9:F2},{10},{11},{12},{13:F2},{14:F2},{15},{16},{17:F2},{18},{19:F2},{20:F2},{21}",
                IsoTimestamp,
                ElapsedMs,
                MouseX,
                MouseY,
                MouseVx,
                MouseVy,
                MouseSpeed,
                MouseAx,
                MouseAy,
                MouseAcc,
                MouseButtons,
                KeyEventType,
                KeyCode,
                DwellTimeMs,
                FlightTimeMs,
                ClickEvents,
                TotalClicks,
                ClickRateCps,
                ScrollDelta,
                ScrollSpeed,
                MouseJerk,
                KeyEventElapsedMs
            );
        }

        public static string CsvHeader()
        {
            return "Timestamp_ISO,Elapsed_MS,Mouse_X,Mouse_Y,Mouse_Vx,Mouse_Vy,Mouse_Speed,Mouse_Ax,Mouse_Ay,Mouse_Acc,Mouse_Buttons,Key_Event,Key_Code,Dwell_Time_MS,Flight_Time_MS,Click_Events,Total_Clicks,Click_Rate_CPS,Scroll_Delta,Scroll_Speed,Mouse_Jerk,Key_Event_Elapsed_MS";
        }
    }

    class Program
    {
        private delegate IntPtr LowLevelHookProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public UIntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public POINT pt;
        }

        private const int WH_KEYBOARD_LL = 13;
        private const int WH_MOUSE_LL = 14;

        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;

        private const int WM_LBUTTONDOWN = 0x0201;
        private const int WM_RBUTTONDOWN = 0x0204;
        private const int WM_MBUTTONDOWN = 0x0207;
        private const int WM_MOUSEWHEEL = 0x020A;
        private const int WM_MOUSEHWHEEL = 0x020E;
        private const uint WM_QUIT = 0x0012;

        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        static extern IntPtr SetWindowsHookEx(int idHook, LowLevelHookProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll")]
        static extern bool TranslateMessage(ref MSG lpMsg);

        [DllImport("user32.dll")]
        static extern IntPtr DispatchMessage(ref MSG lpMsg);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("kernel32.dll")]
        static extern uint GetCurrentThreadId();

        [DllImport("winmm.dll", EntryPoint = "timeBeginPeriod", SetLastError = true)]
        static extern uint TimeBeginPeriod(uint uMilliseconds);

        [DllImport("winmm.dll", EntryPoint = "timeEndPeriod", SetLastError = true)]
        static extern uint TimeEndPeriod(uint uMilliseconds);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CreateWaitableTimerEx(IntPtr attributes, string name, uint flags, uint access);
        [DllImport("kernel32.dll")]
        static extern bool SetWaitableTimer(IntPtr timer, ref long due, int period, IntPtr callback, IntPtr arg, bool resume);
        private static readonly AutoResetEvent SamplingChanged = new AutoResetEvent(false);

        static void WaitForSample(WaitHandle timer, long remainingTicks)
        {
            double delayMs = remainingTicks * 1000.0 / Stopwatch.Frequency;
            long due = -Math.Max(1L, (long)Math.Ceiling(delayMs * 10000));
            if (timer != null && SetWaitableTimer(timer.SafeWaitHandle.DangerousGetHandle(), ref due, 0, IntPtr.Zero, IntPtr.Zero, false))
                WaitHandle.WaitAny(new[] { SamplingChanged, timer });
            else
                SamplingChanged.WaitOne(Math.Max(1, (int)Math.Ceiling(delayMs)));
        }

        private static volatile bool _samplingIdle;
        private static volatile bool _running = true;
        private static volatile bool _paused = false;

        // Sampling mode config: "1MS_SMART" (1000Hz active + 1Hz idle), "1MS_RAW" (1000Hz fixed), "4MS" (250Hz), "10MS" (100Hz)
        private static volatile string _samplingMode = "1MS_SMART";
        private static volatile int _intervalMs = 1;
        private static volatile bool _smartIdleCompression = true;

        private static readonly Stopwatch _sw = Stopwatch.StartNew();

        private static volatile bool _mouseHookInstalled = false;
        private static volatile bool _kbHookInstalled = false;
        private static IntPtr _mouseHookId = IntPtr.Zero;
        private static IntPtr _kbHookId = IntPtr.Zero;
        private static LowLevelHookProc _mouseProc = MouseHookCallback;
        private static LowLevelHookProc _kbProc = KeyboardHookCallback;
        private static uint _hookThreadId = 0;

        // Pending events from low-level hooks
        private static int _pendingLeftClicks = 0;
        private static int _pendingRightClicks = 0;
        private static int _pendingMiddleClicks = 0;
        private static int _pendingScrollVDelta = 0;
        private static int _pendingScrollHDelta = 0;
        private static readonly ConcurrentQueue<KeyEventItem> _keyEventQueue = new ConcurrentQueue<KeyEventItem>();

        // Keyboard hook state (protected only on hook thread)
        private static readonly bool[] _hookKeyStates = new bool[256];
        private static readonly double[] _hookKeyDownTimes = new double[256];
        private static double _hookLastKeyUpTime = -1;

        // Fallback keyboard polling state
        private static readonly bool[] _pollKeyStates = new bool[256];
        private static readonly double[] _pollKeyDownTimes = new double[256];
        private static double _pollLastKeyUpTime = -1;

        private static readonly Queue<SampleRecord> _diskQueue = new Queue<SampleRecord>();
        private static readonly object _queueLock = new object();

        // Kinematics state
        private static int _prevMouseX = 0;
        private static int _prevMouseY = 0;
        private static double _prevVx = 0;
        private static double _prevVy = 0;
        private static double _prevAx = 0;
        private static double _prevAy = 0;
        private static int _prevMouseButtons = 0;
        private static double _totalMouseDistance = 0;
        private static bool _prevLeftDown = false;
        private static bool _prevRightDown = false;
        private static bool _prevMiddleDown = false;

        // Click & scroll aggregation
        private static long _totalClicks = 0;
        private static long _leftClicks = 0;
        private static long _rightClicks = 0;
        private static long _middleClicks = 0;
        private static long _totalScrollUnits = 0;
        private static readonly Queue<double> _recentClickTimestamps = new Queue<double>();
        private static readonly Queue<ScrollSample> _recentScrollEvents = new Queue<ScrollSample>();
        private static int _recentScrollSumUnits = 0;

        // Spatial trail for UI visualization
        private static readonly List<TrailPoint> _recentTrail = new List<TrailPoint>();
        private static int _lastTrailX = -9999;
        private static int _lastTrailY = -9999;

        // Metrics aggregation
        private static long _samplesLogged = 0;
        private static long _ticksProcessed = 0;
        private static long _keystrokesCount = 0;
        private static double _sumDwellTime = 0;
        private static int _dwellCount = 0;
        private static double _sumFlightTime = 0;
        private static int _flightCount = 0;
        private static readonly Queue<double> _recentKeystrokeTimes = new Queue<double>();

        private static readonly List<double> _recentDwells = new List<double>();
        private static readonly List<double> _recentFlights = new List<double>();
        private static double _lastDwell = 0;
        private static double _lastFlight = 0;

        private static string _logDirectory = "logs";
        private static string _currentLogFilePath = "";
        private static StreamWriter _fileWriter = null;

        static void Main(string[] args)
        {
            if (args.Length > 0 && !string.IsNullOrEmpty(args[0]))
            {
                _logDirectory = args[0];
            }
            if (args.Length > 1 && !string.IsNullOrEmpty(args[1]))
            {
                ApplySamplingMode(args[1]);
            }

            if (!Directory.Exists(_logDirectory))
            {
                Directory.CreateDirectory(_logDirectory);
            }

            // 1 ms Windows multimedia timer resolution
            TimeBeginPeriod(1);

            // Start low-level input hooks thread (mouse + keyboard)
            Thread inputHookThread = new Thread(InputHookLoop);
            inputHookThread.IsBackground = true;
            inputHookThread.Priority = ThreadPriority.AboveNormal;
            inputHookThread.Start();

            // Start disk writer thread
            Thread diskWriterThread = new Thread(DiskWriterLoop);
            diskWriterThread.IsBackground = true;
            diskWriterThread.Priority = ThreadPriority.BelowNormal;
            diskWriterThread.Start();

            // Start command listener thread
            Thread commandThread = new Thread(CommandListenerLoop);
            commandThread.IsBackground = true;
            commandThread.Start();

            IntPtr handle = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x1F0003);
            using (var timer = handle == IntPtr.Zero ? null : new EventWaitHandle(false, EventResetMode.AutoReset))
            {
                if (timer != null)
                    timer.SafeWaitHandle = new Microsoft.Win32.SafeHandles.SafeWaitHandle(handle, true);
                RunSamplingLoop(timer);
            }

            // Clean up
            if (_hookThreadId != 0)
            {
                PostThreadMessage(_hookThreadId, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
            }
            TimeEndPeriod(1);
            diskWriterThread.Join(10000);
        }

        static void ApplySamplingMode(string mode)
        {
            string normalized = (mode ?? "").Trim().ToUpperInvariant();
            if (normalized == "1MS_RAW")
            {
                _samplingMode = "1MS_RAW";
                _intervalMs = 1;
                _smartIdleCompression = false;
            }
            else if (normalized == "4MS" || normalized == "250HZ")
            {
                _samplingMode = "4MS";
                _intervalMs = 4;
                _smartIdleCompression = false;
            }
            else if (normalized == "10MS" || normalized == "100HZ")
            {
                _samplingMode = "10MS";
                _intervalMs = 10;
                _smartIdleCompression = false;
            }
            else
            {
                _samplingMode = "1MS_SMART";
                _intervalMs = 1;
                _smartIdleCompression = true;
            }
        }

        static void InputHookLoop()
        {
            _hookThreadId = GetCurrentThreadId();
            using (Process curProcess = Process.GetCurrentProcess())
            using (ProcessModule curModule = curProcess.MainModule)
            {
                IntPtr modHandle = curModule != null ? GetModuleHandle(curModule.ModuleName) : IntPtr.Zero;
                _mouseHookId = SetWindowsHookEx(WH_MOUSE_LL, _mouseProc, modHandle, 0);
                _kbHookId = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, modHandle, 0);
            }

            _mouseHookInstalled = _mouseHookId != IntPtr.Zero;
            _kbHookInstalled = _kbHookId != IntPtr.Zero;

            if (_mouseHookInstalled || _kbHookInstalled)
            {
                MSG msg;
                while (_running && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessage(ref msg);
                }
            }

            if (_mouseHookId != IntPtr.Zero)
            {
                UnhookWindowsHookEx(_mouseHookId);
                _mouseHookId = IntPtr.Zero;
                _mouseHookInstalled = false;
            }
            if (_kbHookId != IntPtr.Zero)
            {
                UnhookWindowsHookEx(_kbHookId);
                _kbHookId = IntPtr.Zero;
                _kbHookInstalled = false;
            }
        }

        static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && !_paused)
            {
                if (_samplingIdle) SamplingChanged.Set();
                int msg = wParam.ToInt32();
                if (msg == WM_LBUTTONDOWN)
                {
                    Interlocked.Increment(ref _pendingLeftClicks);
                }
                else if (msg == WM_RBUTTONDOWN)
                {
                    Interlocked.Increment(ref _pendingRightClicks);
                }
                else if (msg == WM_MBUTTONDOWN)
                {
                    Interlocked.Increment(ref _pendingMiddleClicks);
                }
                else if (msg == WM_MOUSEWHEEL)
                {
                    MSLLHOOKSTRUCT hookStruct = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                    short wheelDelta = (short)((hookStruct.mouseData >> 16) & 0xFFFF);
                    Interlocked.Add(ref _pendingScrollVDelta, wheelDelta);
                }
                else if (msg == WM_MOUSEHWHEEL)
                {
                    MSLLHOOKSTRUCT hookStruct = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                    short hWheelDelta = (short)((hookStruct.mouseData >> 16) & 0xFFFF);
                    Interlocked.Add(ref _pendingScrollHDelta, hWheelDelta);
                }
            }
            return CallNextHookEx(_mouseHookId, nCode, wParam, lParam);
        }

        static IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && !_paused)
            {
                if (_samplingIdle) SamplingChanged.Set();
                int msg = wParam.ToInt32();
                KBDLLHOOKSTRUCT kb = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                int vk = (int)(kb.vkCode & 0xFF);
                double nowMs = ((double)_sw.ElapsedTicks * 1000.0) / Stopwatch.Frequency;

                if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN)
                {
                    if (!_hookKeyStates[vk]) // Ignore OS key auto-repeat
                    {
                        _hookKeyStates[vk] = true;
                        _hookKeyDownTimes[vk] = nowMs;

                        double flightMs = 0.0;
                        if (_hookLastKeyUpTime > 0)
                        {
                            double diff = nowMs - _hookLastKeyUpTime;
                            if (diff > 0 && diff < 5000.0)
                            {
                                flightMs = diff;
                            }
                        }

                        _keyEventQueue.Enqueue(new KeyEventItem
                        {
                            EventType = "DOWN",
                            VkCode = vk,
                            TimestampMs = nowMs,
                            DwellMs = 0.0,
                            FlightMs = flightMs
                        });
                    }
                }
                else if (msg == WM_KEYUP || msg == WM_SYSKEYUP)
                {
                    if (_hookKeyStates[vk])
                    {
                        _hookKeyStates[vk] = false;
                        double dwellMs = 0.0;
                        double downTime = _hookKeyDownTimes[vk];
                        if (downTime > 0)
                        {
                            double diff = nowMs - downTime;
                            if (diff > 0 && diff < 2000.0)
                            {
                                dwellMs = diff;
                            }
                        }
                        _hookLastKeyUpTime = nowMs;

                        _keyEventQueue.Enqueue(new KeyEventItem
                        {
                            EventType = "UP",
                            VkCode = vk,
                            TimestampMs = nowMs,
                            DwellMs = dwellMs,
                            FlightMs = 0.0
                        });
                    }
                }
            }
            return CallNextHookEx(_kbHookId, nCode, wParam, lParam);
        }

        static void CommandListenerLoop()
        {
            try
            {
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (string.Equals(line, "STOP", StringComparison.OrdinalIgnoreCase))
                    {
                        _running = false;
                        SamplingChanged.Set();
                        break;
                    }
                    else if (string.Equals(line, "PAUSE", StringComparison.OrdinalIgnoreCase))
                    {
                        _paused = true;
                        SamplingChanged.Set();
                        Console.WriteLine("{\"type\":\"status\",\"status\":\"paused\"}");
                    }
                    else if (string.Equals(line, "RESUME", StringComparison.OrdinalIgnoreCase))
                    {
                        _paused = false;
                        SamplingChanged.Set();
                        Console.WriteLine("{\"type\":\"status\",\"status\":\"running\"}");
                    }
                    else if (line.StartsWith("MODE ", StringComparison.OrdinalIgnoreCase))
                    {
                        ApplySamplingMode(line.Substring(5));
                        SamplingChanged.Set();
                        Console.WriteLine("{\"type\":\"mode\",\"mode\":\"" + _samplingMode + "\",\"intervalMs\":" + _intervalMs + "}");
                    }
                    else if (line.StartsWith("EXPORT", StringComparison.OrdinalIgnoreCase))
                    {
                        string exportTarget = line.Length > 7 ? line.Substring(7).Trim() : "";
                        ExportData(exportTarget);
                    }
                }
            }
            catch
            {
                // Process exiting or stdin closed
            }
        }

        static void RunSamplingLoop(WaitHandle timer)
        {
            long nextSampleTick = _sw.ElapsedTicks;

            POINT initialPos;
            GetCursorPos(out initialPos);
            _prevMouseX = initialPos.X;
            _prevMouseY = initialPos.Y;

            double prevSampleTimeSeconds = (double)_sw.ElapsedTicks / Stopwatch.Frequency;
            long lastTelemetryTick = _sw.ElapsedTicks;
            long telemetryIntervalTicks = (long)(Stopwatch.Frequency * 0.200); // 5 Hz UI updates
            long idleTickStreak = 0;
            long missedDeadlines = 0;
            bool wokeFromInput = false;

            while (_running)
            {
                if (_paused)
                {
                    SamplingChanged.WaitOne();
                    nextSampleTick = _sw.ElapsedTicks;
                    prevSampleTimeSeconds = nextSampleTick / (double)Stopwatch.Frequency;
                    POINT resumePosition;
                    GetCursorPos(out resumePosition);
                    _prevMouseX = resumePosition.X;
                    _prevMouseY = resumePosition.Y;
                    _prevVx = _prevVy = _prevAx = _prevAy = 0;
                    continue;
                }

                int currentIntervalMs = _intervalMs;
                long targetIntervalTicks = (long)(Stopwatch.Frequency * (currentIntervalMs / 1000.0));
                long currentTick = _sw.ElapsedTicks;
                if (currentTick < nextSampleTick)
                {
                    WaitForSample(timer, nextSampleTick - currentTick);
                    continue;
                }
                nextSampleTick += targetIntervalTicks;
                if (nextSampleTick <= currentTick)
                {
                    missedDeadlines += 1 + (currentTick - nextSampleTick) / targetIntervalTicks;
                    nextSampleTick = currentTick + targetIntervalTicks;
                }

                _ticksProcessed++;
                double currentTimeSeconds = (double)_sw.ElapsedTicks / Stopwatch.Frequency;
                double dt = currentTimeSeconds - prevSampleTimeSeconds;
                if (dt <= 0.0002) dt = currentIntervalMs / 1000.0;
                prevSampleTimeSeconds = currentTimeSeconds;

                double elapsedMs = currentTimeSeconds * 1000.0;
                string isoTime = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");

                // 1. Mouse Kinematics
                POINT pt;
                GetCursorPos(out pt);

                double dx = pt.X - _prevMouseX;
                double dy = pt.Y - _prevMouseY;
                double dist = Math.Sqrt(dx * dx + dy * dy);
                _totalMouseDistance += dist;

                double vx = dx / dt;
                double vy = dy / dt;
                double speed = Math.Sqrt(vx * vx + vy * vy);

                double ax = (vx - _prevVx) / dt;
                double ay = (vy - _prevVy) / dt;
                double acc = Math.Sqrt(ax * ax + ay * ay);

                double jx = (ax - _prevAx) / dt;
                double jy = (ay - _prevAy) / dt;
                double jerk = Math.Sqrt(jx * jx + jy * jy);

                _prevMouseX = pt.X;
                _prevMouseY = pt.Y;
                _prevVx = vx;
                _prevVy = vy;
                _prevAx = ax;
                _prevAy = ay;

                // Spatial trajectory point capture (only when cursor moved >= 3px to keep trail clean)
                if (Math.Abs(pt.X - _lastTrailX) >= 3 || Math.Abs(pt.Y - _lastTrailY) >= 3)
                {
                    _lastTrailX = pt.X;
                    _lastTrailY = pt.Y;
                    lock (_recentTrail)
                    {
                        if (_recentTrail.Count >= 50) _recentTrail.RemoveAt(0);
                        _recentTrail.Add(new TrailPoint { X = pt.X, Y = pt.Y, Speed = speed });
                    }
                }

                // Mouse buttons
                bool leftDown = (GetAsyncKeyState(0x01) & 0x8000) != 0;
                bool rightDown = (GetAsyncKeyState(0x02) & 0x8000) != 0;
                bool middleDown = (GetAsyncKeyState(0x04) & 0x8000) != 0;
                int mouseButtons = 0;
                if (leftDown) mouseButtons |= 1;
                if (rightDown) mouseButtons |= 2;
                if (middleDown) mouseButtons |= 4;
                bool buttonsChanged = mouseButtons != _prevMouseButtons;
                _prevMouseButtons = mouseButtons;

                // Click count & rate
                int leftClicksTick = Interlocked.Exchange(ref _pendingLeftClicks, 0);
                int rightClicksTick = Interlocked.Exchange(ref _pendingRightClicks, 0);
                int middleClicksTick = Interlocked.Exchange(ref _pendingMiddleClicks, 0);

                if (!_mouseHookInstalled)
                {
                    if (leftDown && !_prevLeftDown) leftClicksTick++;
                    if (rightDown && !_prevRightDown) rightClicksTick++;
                    if (middleDown && !_prevMiddleDown) middleClicksTick++;
                }
                _prevLeftDown = leftDown;
                _prevRightDown = rightDown;
                _prevMiddleDown = middleDown;

                int clickEvents = 0;
                if (leftClicksTick > 0) { clickEvents |= 1; _leftClicks += leftClicksTick; }
                if (rightClicksTick > 0) { clickEvents |= 2; _rightClicks += rightClicksTick; }
                if (middleClicksTick > 0) { clickEvents |= 4; _middleClicks += middleClicksTick; }

                int totalClicksTick = leftClicksTick + rightClicksTick + middleClicksTick;
                if (totalClicksTick > 0)
                {
                    _totalClicks += totalClicksTick;
                    for (int c = 0; c < totalClicksTick; c++)
                    {
                        _recentClickTimestamps.Enqueue(elapsedMs);
                    }
                }

                while (_recentClickTimestamps.Count > 0 && (elapsedMs - _recentClickTimestamps.Peek()) > 1000.0)
                {
                    _recentClickTimestamps.Dequeue();
                }
                double clickRateCps = _recentClickTimestamps.Count;

                // Scroll delta & scroll speed
                int scrollV = Interlocked.Exchange(ref _pendingScrollVDelta, 0);
                int scrollH = Interlocked.Exchange(ref _pendingScrollHDelta, 0);
                int scrollDelta = scrollV != 0 ? scrollV : scrollH;
                int absScroll = Math.Abs(scrollV) + Math.Abs(scrollH);
                _totalScrollUnits += absScroll;

                double tickScrollSpeed = absScroll / dt;
                if (absScroll > 0)
                {
                    _recentScrollEvents.Enqueue(new ScrollSample { TimeMs = elapsedMs, AbsUnits = absScroll });
                    _recentScrollSumUnits += absScroll;
                }

                while (_recentScrollEvents.Count > 0 && (elapsedMs - _recentScrollEvents.Peek().TimeMs) > 500.0)
                {
                    ScrollSample expired = _recentScrollEvents.Dequeue();
                    _recentScrollSumUnits -= expired.AbsUnits;
                }
                if (_recentScrollSumUnits < 0) _recentScrollSumUnits = 0;
                double windowScrollSpeed = _recentScrollSumUnits / 0.5;

                // 2. Keyboard Kinematics (drain low-level hook queue or fallback poll)
                string keyEventType = "NONE";
                int detectedKeyCode = 0;
                double dwellMs = 0.0;
                double flightMs = 0.0;
                bool hasKeyEvent = false;
                string keyEventElapsedMs = "";

                if (_kbHookInstalled)
                {
                    KeyEventItem kbItem;
                    if (_keyEventQueue.TryDequeue(out kbItem))
                    {
                        hasKeyEvent = true;
                        keyEventType = kbItem.EventType;
                        detectedKeyCode = kbItem.VkCode;
                        keyEventElapsedMs = kbItem.TimestampMs.ToString("F3", CultureInfo.InvariantCulture);
                        dwellMs = kbItem.DwellMs;
                        flightMs = kbItem.FlightMs;

                        if (kbItem.EventType == "DOWN")
                        {
                            _keystrokesCount++;
                            _recentKeystrokeTimes.Enqueue(elapsedMs);
                            if (flightMs > 0)
                            {
                                _lastFlight = flightMs;
                                _sumFlightTime += flightMs;
                                _flightCount++;
                                lock (_recentFlights)
                                {
                                    if (_recentFlights.Count > 40) _recentFlights.RemoveAt(0);
                                    _recentFlights.Add(flightMs);
                                }
                            }
                        }
                        else if (kbItem.EventType == "UP" && dwellMs > 0)
                        {
                            _lastDwell = dwellMs;
                            _sumDwellTime += dwellMs;
                            _dwellCount++;
                            lock (_recentDwells)
                            {
                                if (_recentDwells.Count > 40) _recentDwells.RemoveAt(0);
                                _recentDwells.Add(dwellMs);
                            }
                        }
                    }
                }
                else
                {
                    // Fallback polling if keyboard hook is unavailable
                    for (int vk = 8; vk <= 222; vk++)
                    {
                        if (vk == 1 || vk == 2 || vk == 4) continue;
                        bool isDown = (GetAsyncKeyState(vk) & 0x8000) != 0;
                        bool wasDown = _pollKeyStates[vk];

                        if (isDown && !wasDown)
                        {
                            _pollKeyStates[vk] = true;
                            _pollKeyDownTimes[vk] = elapsedMs;
                            keyEventType = "DOWN";
                            detectedKeyCode = vk;
                            hasKeyEvent = true;
                            _keystrokesCount++;
                            _recentKeystrokeTimes.Enqueue(elapsedMs);

                            if (_pollLastKeyUpTime > 0)
                            {
                                flightMs = elapsedMs - _pollLastKeyUpTime;
                                if (flightMs > 0 && flightMs < 5000)
                                {
                                    _lastFlight = flightMs;
                                    _sumFlightTime += flightMs;
                                    _flightCount++;
                                    lock (_recentFlights)
                                    {
                                        if (_recentFlights.Count > 40) _recentFlights.RemoveAt(0);
                                        _recentFlights.Add(flightMs);
                                    }
                                }
                            }
                        }
                        else if (!isDown && wasDown)
                        {
                            _pollKeyStates[vk] = false;
                            keyEventType = "UP";
                            detectedKeyCode = vk;
                            hasKeyEvent = true;
                            double pressTime = _pollKeyDownTimes[vk];
                            if (pressTime > 0)
                            {
                                dwellMs = elapsedMs - pressTime;
                                if (dwellMs > 0 && dwellMs < 2000)
                                {
                                    _lastDwell = dwellMs;
                                    _sumDwellTime += dwellMs;
                                    _dwellCount++;
                                    lock (_recentDwells)
                                    {
                                        if (_recentDwells.Count > 40) _recentDwells.RemoveAt(0);
                                        _recentDwells.Add(dwellMs);
                                    }
                                }
                            }
                            _pollLastKeyUpTime = elapsedMs;
                        }
                    }
                }

                // Prune rolling 10-second typing window for WPM calculation
                while (_recentKeystrokeTimes.Count > 0 && (elapsedMs - _recentKeystrokeTimes.Peek()) > 10000.0)
                {
                    _recentKeystrokeTimes.Dequeue();
                }

                // 3. Smart Idle Compression vs Fixed Logging
                bool hasInputActivity = wokeFromInput || (dx != 0) || (dy != 0) || buttonsChanged || (totalClicksTick > 0) || (absScroll > 0) || hasKeyEvent;
                wokeFromInput = false;
                bool shouldLogRow = true;

                if (_smartIdleCompression)
                {
                    if (hasInputActivity)
                    {
                        idleTickStreak = 0;
                        shouldLogRow = true;
                    }
                    else
                    {
                        idleTickStreak++;
                        // Emit 1 Hz heartbeat row when stationary to keep timeline continuous with <1% disk load
                        shouldLogRow = (idleTickStreak >= 1000);
                    }
                }

                if (shouldLogRow)
                {
                    SampleRecord sample = new SampleRecord
                    {
                        IsoTimestamp = isoTime,
                        ElapsedMs = elapsedMs,
                        MouseX = pt.X,
                        MouseY = pt.Y,
                        MouseVx = vx,
                        MouseVy = vy,
                        MouseSpeed = speed,
                        MouseAx = ax,
                        MouseAy = ay,
                        MouseAcc = acc,
                        MouseButtons = mouseButtons,
                        KeyEventType = keyEventType,
                        KeyCode = detectedKeyCode,
                        DwellTimeMs = dwellMs,
                        FlightTimeMs = flightMs,
                        ClickEvents = clickEvents,
                        TotalClicks = _totalClicks,
                        ClickRateCps = clickRateCps,
                        ScrollDelta = scrollDelta,
                        ScrollSpeed = tickScrollSpeed,
                        KeyEventElapsedMs = keyEventElapsedMs,
                        MouseJerk = jerk
                    };

                    lock (_queueLock)
                    {
                        _diskQueue.Enqueue(sample);
                        _samplesLogged++;
                    }
                }

                // 4. Emit Telemetry to stdout at 5 Hz (every 200ms)
                if (_sw.ElapsedTicks - lastTelemetryTick >= telemetryIntervalTicks)
                {
                    lastTelemetryTick = _sw.ElapsedTicks;
                    EmitTelemetry(pt.X, pt.Y, speed, acc, jerk, clickRateCps, windowScrollSpeed, elapsedMs, missedDeadlines);
                }
                if (_smartIdleCompression && idleTickStreak >= 1000 && _mouseHookInstalled && _kbHookInstalled)
                {
                    _samplingIdle = true;
                    wokeFromInput = SamplingChanged.WaitOne(1000);
                    _samplingIdle = false;
                    nextSampleTick = _sw.ElapsedTicks;
                    prevSampleTimeSeconds = nextSampleTick / (double)Stopwatch.Frequency - currentIntervalMs / 1000.0;
                    POINT idlePosition;
                    GetCursorPos(out idlePosition);
                    _prevMouseX = idlePosition.X;
                    _prevMouseY = idlePosition.Y;
                    _prevVx = _prevVy = _prevAx = _prevAy = 0;
                }

            }
        }

        static void EmitTelemetry(int x, int y, double speed, double acc, double jerk, double clickRateCps, double scrollSpeed, double elapsedMs, long missedDeadlines)
        {
            double avgDwell = _dwellCount > 0 ? (_sumDwellTime / _dwellCount) : 0;
            double avgFlight = _flightCount > 0 ? (_sumFlightTime / _flightCount) : 0;
            double scrollNotchesPerSec = scrollSpeed / 120.0;
            double totalScrollNotches = _totalScrollUnits / 120.0;
            double wpm = (_recentKeystrokeTimes.Count / 5.0) * 6.0; // 10s window -> *6 for per minute, /5 chars per word
            int activeHz = 1000 / Math.Max(1, _intervalMs);

            StringBuilder dwellsJson = new StringBuilder("[");
            lock (_recentDwells)
            {
                for (int i = 0; i < _recentDwells.Count; i++)
                {
                    if (i > 0) dwellsJson.Append(",");
                    dwellsJson.Append(_recentDwells[i].ToString("F1", CultureInfo.InvariantCulture));
                }
            }
            dwellsJson.Append("]");

            StringBuilder flightsJson = new StringBuilder("[");
            lock (_recentFlights)
            {
                for (int i = 0; i < _recentFlights.Count; i++)
                {
                    if (i > 0) flightsJson.Append(",");
                    flightsJson.Append(_recentFlights[i].ToString("F1", CultureInfo.InvariantCulture));
                }
            }
            flightsJson.Append("]");

            StringBuilder trailJson = new StringBuilder("[");
            lock (_recentTrail)
            {
                for (int i = 0; i < _recentTrail.Count; i++)
                {
                    if (i > 0) trailJson.Append(",");
                    trailJson.AppendFormat(CultureInfo.InvariantCulture, "[{0},{1},{2:0}]",
                        _recentTrail[i].X, _recentTrail[i].Y, _recentTrail[i].Speed);
                }
            }
            trailJson.Append("]");

            string json = string.Format(CultureInfo.InvariantCulture,
                "{{\"type\":\"telemetry\",\"elapsedMs\":{0:0},\"samples\":{1},\"ticks\":{2},\"mode\":\"{3}\",\"intervalMs\":{4},\"hz\":{5},\"mouse\":{{\"x\":{6},\"y\":{7},\"speed\":{8:0.0},\"acc\":{9:0.0},\"jerk\":{10:0.0},\"distance\":{11:0},\"clicks\":{12},\"leftClicks\":{13},\"rightClicks\":{14},\"middleClicks\":{15},\"clickRate\":{16:0.0},\"scrollSpeed\":{17:0.0},\"scrollNotchesPerSec\":{18:0.0},\"totalScrollNotches\":{19:0.0},\"trail\":{20}}},\"typing\":{{\"keys\":{21},\"wpm\":{22:0.0},\"lastDwell\":{23:0.0},\"lastFlight\":{24:0.0},\"avgDwell\":{25:0.0},\"avgFlight\":{26:0.0},\"recentDwells\":{27},\"recentFlights\":{28}}}}}",
                elapsedMs,
                _samplesLogged,
                _ticksProcessed,
                _samplingMode,
                _intervalMs,
                activeHz,
                x,
                y,
                speed,
                acc,
                jerk,
                (long)_totalMouseDistance,
                _totalClicks,
                _leftClicks,
                _rightClicks,
                _middleClicks,
                clickRateCps,
                scrollSpeed,
                scrollNotchesPerSec,
                totalScrollNotches,
                trailJson.ToString(),
                _keystrokesCount,
                wpm,
                _lastDwell,
                _lastFlight,
                avgDwell,
                avgFlight,
                dwellsJson.ToString(),
                flightsJson.ToString()
            );

            Console.WriteLine("{\"missedDeadlines\":" + missedDeadlines + "," + json.Substring(1));
        }

        static void DiskWriterLoop()
        {
            List<SampleRecord> batch = new List<SampleRecord>(2000);

            while (_running)
            {
                Thread.Sleep(1000); // Flush once per second to eliminate disk thrashing

                batch.Clear();
                lock (_queueLock)
                {
                    while (_diskQueue.Count > 0 && batch.Count < 5000)
                    {
                        batch.Add(_diskQueue.Dequeue());
                    }
                }

                if (batch.Count > 0)
                {
                    WriteBatchToDisk(batch);
                }
            }

            FlushDiskQueue(true);
        }

        static readonly object WriterLock = new object();

        static void WriteBatchToDisk(List<SampleRecord> batch)
        {
            lock (WriterLock) WriteBatchLocked(batch);
        }

        static void WriteBatchLocked(List<SampleRecord> batch)
        {
            try
            {
                string targetDate = DateTime.UtcNow.ToString("yyyy-MM-dd");
                string expectedPath = Path.Combine(_logDirectory, "kinematics_" + targetDate + ".csv");

                if (_fileWriter == null || _currentLogFilePath != expectedPath)
                {
                    if (_fileWriter != null)
                    {
                        _fileWriter.Flush();
                        _fileWriter.Close();
                    }

                    bool isNewFile = !File.Exists(expectedPath);
                    if (!isNewFile)
                    {
                        string existingHeader = null;
                        using (StreamReader sr = new StreamReader(expectedPath, Encoding.UTF8))
                        {
                            existingHeader = sr.ReadLine();
                        }
                        if (existingHeader != SampleRecord.CsvHeader())
                        {
                            string backupPath = Path.Combine(_logDirectory, "kinematics_" + targetDate + "_legacy_" + DateTime.UtcNow.ToString("HHmmss") + ".csv");
                            File.Move(expectedPath, backupPath);
                            isNewFile = true;
                        }
                    }

                    FileStream fs = new FileStream(expectedPath, FileMode.Append, FileAccess.Write, FileShare.Read, 65536);
                    _fileWriter = new StreamWriter(fs, Encoding.UTF8);
                    _currentLogFilePath = expectedPath;

                    if (isNewFile)
                    {
                        _fileWriter.WriteLine(SampleRecord.CsvHeader());
                    }
                }

                for (int i = 0; i < batch.Count; i++)
                {
                    _fileWriter.WriteLine(batch[i].ToCsvRow());
                }

                _fileWriter.Flush();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Disk write error: " + ex.Message);
            }
        }

        static void FlushDiskQueue(bool closeWriter)
        {
            List<SampleRecord> remaining = new List<SampleRecord>();
            lock (_queueLock)
            {
                while (_diskQueue.Count > 0)
                {
                    remaining.Add(_diskQueue.Dequeue());
                }
            }

            if (remaining.Count > 0)
            {
                WriteBatchToDisk(remaining);
            }

            if (closeWriter && _fileWriter != null)
            {
                try
                {
                    _fileWriter.Flush();
                    _fileWriter.Close();
                    _fileWriter = null;
                }
                catch { }
            }
        }

        static void ExportData(string targetPath)
        {
            try
            {
                if (string.IsNullOrEmpty(targetPath))
                {
                    string timestamp = DateTime.UtcNow.ToString("yyyyMMdd_HHmmss");
                    targetPath = Path.Combine(_logDirectory, "export_kinematics_" + timestamp + ".csv");
                }

                string todayCsv = _currentLogFilePath;
                if (!string.IsNullOrEmpty(todayCsv) && File.Exists(todayCsv))
                {
                    lock (WriterLock) File.Copy(todayCsv, targetPath, true);
                    Console.WriteLine("{\"type\":\"export_done\",\"path\":\"" + targetPath.Replace("\\", "\\\\") + "\"}");
                }
                else
                {
                    Console.WriteLine("{\"type\":\"export_error\",\"message\":\"No log file found to export yet\"}");
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("{\"type\":\"export_error\",\"message\":\"" + ex.Message.Replace("\"", "\\\"") + "\"}");
            }
        }
    }
}
