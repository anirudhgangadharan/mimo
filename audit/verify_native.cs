using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Collections.Concurrent;
using KinematicsTracker;

// Calls isolated methods only: never starts Program.Main, hooks, or input injection.
class AuditNative {
    static Type T = typeof(SampleRecord).Assembly.GetType("KinematicsTracker.Program");
    static BindingFlags F = BindingFlags.Static | BindingFlags.NonPublic;
    static object Get(string name) { return T.GetField(name, F).GetValue(null); }
    static void Set(string name, object value) { T.GetField(name, F).SetValue(null, value); }
    static void Call(string name, params object[] args) { T.GetMethod(name, F).Invoke(null, args); }
    static void Key(int message, IntPtr ptr) { Call("KeyboardHookCallback", 0, new IntPtr(message), ptr); }
    static void Main(string[] args) {
        string root = Path.GetFullPath(args[0]);
        Directory.CreateDirectory(root);
        IntPtr ptr = Marshal.AllocHGlobal(24);
        try {
            for(int i=0;i<24;i++) Marshal.WriteByte(ptr,i,0);
            Marshal.WriteInt32(ptr,65);
            Key(0x100,ptr); // A down
            Set("_paused",true);
            Key(0x101,ptr); // A up while paused
            Set("_paused",false);
            Key(0x100,ptr); // next A down is discarded
            var events = (ConcurrentQueue<KeyEventItem>)Get("_keyEventQueue");
            Console.WriteLine("pause_resume: queued_events="+events.Count+" stuck_key="+((bool[])Get("_hookKeyStates"))[65]);
        } finally { Marshal.FreeHGlobal(ptr); }

        string invalid = Path.Combine(root,"not-a-directory");
        File.WriteAllText(invalid,"fixture");
        Set("_logDirectory",invalid);
        var queue = (Queue<SampleRecord>)Get("_diskQueue");
        queue.Enqueue(new SampleRecord { IsoTimestamp="2000-01-01T23:59:59.999Z", KeyEventType="NONE" });
        Call("FlushDiskQueue",true);
        Console.WriteLine("failed_disk_write: queue_after="+queue.Count);

        Set("_logDirectory",root);
        var batch = new List<SampleRecord> { new SampleRecord { IsoTimestamp="2000-01-01T23:59:59.999Z", KeyEventType="NONE" } };
        Call("WriteBatchToDisk",batch);
        Call("FlushDiskQueue",true);
        string actual = (string)Get("_currentLogFilePath");
        Console.WriteLine("date_routing: sample_date=2000-01-01 file="+Path.GetFileName(actual));
        Console.SetIn(new StringReader(""));
        Call("CommandListenerLoop");
        Console.WriteLine("parent_stdin_eof: running="+Get("_running"));
    }
}
