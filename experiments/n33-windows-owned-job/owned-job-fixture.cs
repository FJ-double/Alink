// N33/N34 disposable Windows x64 process-ownership fixture. Not a production adapter.
using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Linq;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static partial class OwnedJobFixture
{
    private const uint CREATE_SUSPENDED = 0x00000004,
        CREATE_UNICODE_ENVIRONMENT = 0x00000400, EXTENDED_STARTUPINFO_PRESENT = 0x00080000,
        CREATE_NO_WINDOW = 0x08000000, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    private const uint SYNCHRONIZE = 0x00100000, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint WAIT_OBJECT_0 = 0, WAIT_TIMEOUT = 0x102;
    private const int JobObjectBasicAccountingInformation = 1, JobObjectExtendedLimitInformation = 9;
    private static readonly IntPtr JOB_LIST_ATTRIBUTE = new IntPtr(0x0002000D);
    private static readonly string Exe = Assembly.GetExecutingAssembly().Location;

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public ushort wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime { public uint Low, High; }

    [DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] value, uint bytes);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] value, uint bytes, IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref UIntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        UIntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", EntryPoint="CreateProcessW", ExactSpelling=true, SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern bool CreateWithJob(string application, StringBuilder cmd, IntPtr pa, IntPtr ta,
        bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx si, out ProcessInfo pi);
    [DllImport("kernel32.dll", EntryPoint="CreateProcessW", ExactSpelling=true, SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern bool CreateInherited(string application, StringBuilder cmd, IntPtr pa, IntPtr ta,
        bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern IntPtr OpenProcess(uint desired, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool DuplicateHandle(IntPtr fromProcess, IntPtr fromHandle,
        IntPtr toProcess, out IntPtr toHandle, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint GetProcessId(IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetProcessTimes(IntPtr process, out FileTime created, out FileTime exited,
        out FileTime kernel, out FileTime user);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint wait);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Need(bool result, string step)
    {
        if (!result) throw new Win32Exception(Marshal.GetLastWin32Error(), step);
    }
    private static void Check(bool truth, string step)
    {
        if (!truth) throw new InvalidOperationException(step);
    }
    private static ulong Created(IntPtr handle)
    {
        FileTime birth, exit, kernel, user;
        Need(GetProcessTimes(handle, out birth, out exit, out kernel, out user), "GetProcessTimes");
        return ((ulong)birth.High << 32) | birth.Low;
    }
    private static bool Member(IntPtr process, IntPtr job)
    {
        bool value;
        Need(IsProcessInJob(process, job, out value), "IsProcessInJob");
        return value;
    }
    private static uint ExitCode(IntPtr process)
    {
        uint code;
        Need(GetExitCodeProcess(process,out code),"GetExitCodeProcess");
        return code;
    }
    private static bool Exited(IntPtr process, uint wait = 0)
    {
        var result = WaitForSingleObject(process, wait);
        if (result == WAIT_OBJECT_0) return true;
        if (result == WAIT_TIMEOUT) return false;
        throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject");
    }
    private static string Quote(string path)
    {
        Check(path.Length > 0 && !path.Contains("\"") && !path.EndsWith("\\", StringComparison.Ordinal),
            "invalid disposable fixture path");
        return "\"" + path + "\"";
    }
    private static StringBuilder Command(string mode, string dir, string nonce)
    {
        return new StringBuilder(Quote(Exe) + " " + mode + " " + Quote(dir) + " " + nonce);
    }
    private static IntPtr CleanEnvironment(string dir)
    {
        string sys = Environment.GetEnvironmentVariable("SystemRoot");
        Check(!String.IsNullOrEmpty(sys), "Windows system root not available");
        // Explicit minimal child block. No inherited application, identity-provider or proxy settings.
        return Marshal.StringToHGlobalUni("PATH="+Path.Combine(sys, "System32")+"\0SystemRoot="+sys+
            "\0TEMP="+dir+"\0TMP="+dir+"\0WINDIR="+sys+"\0HOME="+dir+"\0USERPROFILE="+dir+
            "\0APPDATA="+dir+"\0LOCALAPPDATA="+dir+"\0\0");
    }

    private sealed class Owned : IDisposable
    {
        private IntPtr job;
        private ProcessInfo root;
        private IntPtr grand;
        private readonly string dir, nonce;
        private bool stopAccepted;

        internal Owned(string dir, bool pauseBeforeResume = false, bool crashWitnessRun = false, OfflineRecipe version = null)
        {
            this.dir=dir;
            nonce=(crashWitnessRun?"n34-":"")+Guid.NewGuid().ToString("N");
            job=CreateJobObjectW(IntPtr.Zero, null); // Unnamed; no inheritable handle, never reopened.
            Need(job!=IntPtr.Zero,"CreateJobObjectW");
            try
            {
                var config=new byte[144];
                BitConverter.GetBytes(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).CopyTo(config,16);
                Need(SetInformationJobObject(job,JobObjectExtendedLimitInformation,config,(uint)config.Length),"set owned Job limit");
                var bytes=UIntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero,version==null?1:2,0,ref bytes);
                Check(bytes.ToUInt64()>0&&bytes.ToUInt64()<=65536,"unsupported process attribute list");
                var list=Marshal.AllocHGlobal((int)bytes.ToUInt64());
                var value=Marshal.AllocHGlobal(IntPtr.Size);
                var env=CleanEnvironment(dir);
                bool initialized=false;
                try
                {
                    Need(InitializeProcThreadAttributeList(list,version==null?1:2,0,ref bytes),"Initialize owned attributes");
                    initialized=true;
                    Marshal.WriteIntPtr(value,job);
                    Need(UpdateProcThreadAttribute(list,0,JOB_LIST_ATTRIBUTE,value,new UIntPtr((uint)IntPtr.Size),
                        IntPtr.Zero,IntPtr.Zero),"attach owned Job at creation");
                    var si=new StartupInfoEx { Attributes=list, Info=new StartupInfo { cb=(uint)Marshal.SizeOf(typeof(StartupInfoEx)) } };
                    var app=version==null?Exe:version.Application;
                    var command=version==null?Command("--fixture-child",dir,nonce):version.Command;
                    if(version!=null)version.AttachOutput(list,ref si.Info);
                    Need(CreateWithJob(app,command,IntPtr.Zero,IntPtr.Zero,version!=null,
                        CREATE_SUSPENDED|EXTENDED_STARTUPINFO_PRESENT|CREATE_UNICODE_ENVIRONMENT|CREATE_NO_WINDOW,
                        env,dir,ref si,out root),"CreateProcessW owned suspended child");
                }
                finally
                {
                    if(initialized)DeleteProcThreadAttributeList(list);
                    Marshal.FreeHGlobal(list);Marshal.FreeHGlobal(value);Marshal.FreeHGlobal(env);
                }
                Check(Member(root.Process,job),"owned root not in expected Job before resume");
                Check(Active()==1,"unverified owned root accounting before resume");
                if(!pauseBeforeResume)Need(ResumeThread(root.Thread)!=0xffffffff,"resume pre-contained child");
            }
            catch
            {
                // The directly returned handle is ours, and this failure path is before resume.
                // This is never an arbitrary PID fallback, even if membership query itself failed.
                if(root.Process!=IntPtr.Zero&&!Exited(root.Process))
                {
                    TerminateProcess(root.Process,74);
                    Exited(root.Process,4000);
                }
                Dispose();
                throw;
            }
        }

        internal IntPtr Root { get { return root.Process; } }
        internal IntPtr Grand { get { return grand; } }
        internal bool Contains(IntPtr process) { return Member(process,job); }

        [DllImport("kernel32.dll", SetLastError=true, ExactSpelling=true, CharSet=CharSet.Unicode)]
        private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref uint size);

        internal uint[] LiveMemberIds()
        {
            var buffer=new byte[8+32*IntPtr.Size];
            Need(QueryInformationJobObject(job,3,buffer,(uint)buffer.Length,IntPtr.Zero),"Query only private Job members");
            int n=BitConverter.ToInt32(buffer,4);
            Check(n>=0&&n<=32,"Unexpected private Job list length");
            var ids=new uint[n];
            for(int i=0;i<n;i++)ids[i]=checked((uint)BitConverter.ToUInt64(buffer,8+i*IntPtr.Size));
            return ids;
        }

        internal string KnownMembers()
        {
            var ids=LiveMemberIds();uint r=GetProcessId(Root),g=GetProcessId(Grand);
            Check(ids.Contains(r)&&ids.Contains(g),"Job membership list lacks an original verified fixture process");
            Check(!Contains(GetCurrentProcess()),"Fixture supervisor unexpectedly in its private child Job");
            var result=new List<string>();
            foreach(var id in ids)
            {
                if(id==r){result.Add("fixture-root");continue;}
                if(id==g){result.Add("fixture-grandchild");continue;}
                // Read the basename of dynamically listed owned Job members only.
                // No unknown process is ever signaled using a PID.
                var p=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,id);
                Need(p!=IntPtr.Zero,"Open a member of the private Job for image classification");
                string image;
                try
                {
                    Check(Contains(p),"Listed process no longer belongs to the private Job");
                    uint size=512;
                    var buffer=new StringBuilder((int)size);
                    Need(QueryFullProcessImageNameW(p,0,buffer,ref size),"Query owned Job member executable");
                    image=Path.GetFileName(buffer.ToString());
                }
                finally { CloseHandle(p); }
                result.Add(image);
                Check(String.Equals(image,"conhost.exe",StringComparison.OrdinalIgnoreCase),
                    "Unexpected local Job companion: "+image);
            }
            return String.Join(",",result);
        }

        // A Job handle is never shared. Export only the already validated member handles, which
        // the exact launcher may duplicate with restricted query/wait access before forcing a crash.
        internal void PublishCrashWitnesses(bool paused)
        {
            var ids=LiveMemberIds();uint r=GetProcessId(Root),g=paused?0:GetProcessId(Grand);
            Check(!Contains(GetCurrentProcess())&&ids.Contains(r)&&
                (paused?ids.Length==1:ids.Contains(g))&&Active()==ids.Length,
                "private Job members not stable at handoff");
            var borrowed=new List<IntPtr>();
            var records=new List<string>();
            try
            {
                foreach(uint id in ids)
                {
                    IntPtr p;
                    string role;
                    if(id==r){p=Root;role="root";}
                    else if(id==g){p=Grand;role="grandchild";}
                    else
                    {
                        p=OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,false,id);
                        Need(p!=IntPtr.Zero,"open enumerated private Job member for wait only");
                        borrowed.Add(p);
                        Check(Contains(p),"enumerated companion no longer in the exact private Job");
                        uint size=512;
                        var image=new StringBuilder((int)size);
                        Need(QueryFullProcessImageNameW(p,0,image,ref size),"classify exact private Job companion");
                        role=Path.GetFileName(image.ToString()).ToLowerInvariant();
                        Check(role=="conhost.exe","unexpected private Job companion");
                    }
                    Check(GetProcessId(p)==id&&Contains(p)&&!Exited(p),"member identity not valid at handoff");
                    records.Add(role+":"+p.ToInt64()+":"+id+":"+Created(p));
                }
                Check(new HashSet<uint>(ids).SetEquals(LiveMemberIds())&&Active()==ids.Length,
                    "private Job changed while recording members");
                // Deliberately distinguish containment before resume from started/ready.
                Console.WriteLine((paused?"BOUND":"READY")+"|"+String.Join("|",records));
                Console.Out.Flush();
                // Keep the known disposable supervisor bounded if the test launcher disappears.
                Thread.Sleep(25000);
                throw new TimeoutException("crash was not invoked before the fixture supervisor deadline");
            }
            finally { foreach(var h in borrowed)CloseHandle(h); }
        }

        internal int Active()
        {
            var value=new byte[48];
            Need(QueryInformationJobObject(job,JobObjectBasicAccountingInformation,value,(uint)value.Length,IntPtr.Zero),
                "Query owned Job accounting");
            return BitConverter.ToInt32(value,40);
        }

        internal void WaitForGrand()
        {
            var marker=Path.Combine(dir,"grand."+nonce+".txt");
            var count=Stopwatch.StartNew();
            while(!File.Exists(marker)&&count.ElapsedMilliseconds<8000)
            {
                Check(!Exited(root.Process),"fixture root unexpectedly exited before grandchild evidence");
                Thread.Sleep(10);
            }
            Check(File.Exists(marker),"grandchild evidence timeout");
            var parts=File.ReadAllText(marker).Split(':');
            Check(parts.Length==2,"invalid observation evidence");
            uint pid=UInt32.Parse(parts[0]);ulong expected=UInt64.Parse(parts[1]);
            // Observation only. Validate both kernel birth identity and actual owned Job membership.
            // No termination or signaling uses this PID; ownership derives from the original Job handle.
            grand=OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,false,pid);
            Need(grand!=IntPtr.Zero,"open observation handle for explicitly reported fixture grandchild");
            Check(Member(grand,job)&&Created(grand)==expected,"grandchild handle identity or Job membership not confirmed");
            Check(!Exited(grand)&&!Exited(root.Process)&&Active()>=2,"fixture process tree not fully live in owned Job");
        }

        internal void LetFixtureRootExit()
        {
            File.WriteAllText(Path.Combine(dir,"root-exit."+nonce),"synthetic parent-first exit");
        }

        internal void Stop()
        {
            if(stopAccepted)return;
            Need(TerminateJobObject(job,73),"Terminate owned Job");
            stopAccepted=true;
        }

        internal bool ConfirmClosed(int budgetMillis)
        {
            var deadline=Stopwatch.StartNew();
            do
            {
                if(Active()==0&&Exited(root.Process)&&(grand==IntPtr.Zero||Exited(grand)))return true;
                if(deadline.ElapsedMilliseconds>=budgetMillis)break;
                Thread.Sleep(10);
            }while(true);
            return false;
        }

        public void Dispose()
        {
            if(job!=IntPtr.Zero)
            {
                // Always keep the Job handle through closure proof during normal stop.
                // Disposal is fail-safe only, and not the structured proof returned above.
                CloseHandle(job);job=IntPtr.Zero;
            }
            if(grand!=IntPtr.Zero){CloseHandle(grand);grand=IntPtr.Zero;}
            if(root.Thread!=IntPtr.Zero){CloseHandle(root.Thread);root.Thread=IntPtr.Zero;}
            if(root.Process!=IntPtr.Zero){CloseHandle(root.Process);root.Process=IntPtr.Zero;}
        }
    }

    private static int Child(string dir,string nonce)
    {
        var si=new StartupInfo { cb=(uint)Marshal.SizeOf(typeof(StartupInfo)) };
        ProcessInfo pi;
        var env=CleanEnvironment(dir);
        try
        {
            // A normal descendant made by this already-contained process, no breakaway flags.
            Need(CreateInherited(Exe,Command("--fixture-grandchild",dir,nonce),IntPtr.Zero,IntPtr.Zero,
                false,CREATE_NO_WINDOW|CREATE_UNICODE_ENVIRONMENT,env,dir,ref si,out pi),"spawn in-job grandchild");
        }
        finally { Marshal.FreeHGlobal(env); }
        try
        {
            var pending=Path.Combine(dir,"grand."+nonce+".pending");
            File.WriteAllText(pending,pi.Pid.ToString()+":"+Created(pi.Process).ToString());
            File.Move(pending,Path.Combine(dir,"grand."+nonce+".txt"));
            for(int i=0;i<(nonce.StartsWith("n34-",StringComparison.Ordinal)?1200:400);i++)
            {
                if(File.Exists(Path.Combine(dir,"root-exit."+nonce)))return 17;
                Thread.Sleep(25);
            }
            return 29; // Standalone fixture timeout, not an indefinite background process.
        }
        finally { CloseHandle(pi.Thread);CloseHandle(pi.Process); }
    }

    private sealed class WaitWitness : IDisposable
    {
        internal IntPtr Handle;
        internal string Role;
        internal uint Pid;
        internal ulong Birth;
        internal string Identity { get { return Role+":"+Pid+"@"+Birth; } }
        public void Dispose() { if(Handle!=IntPtr.Zero){CloseHandle(Handle);Handle=IntPtr.Zero;} }
    }

    private sealed class CrashSupervisor : IDisposable
    {
        private const uint TestCrashExit=91;
        private Process supervisor;
        private IntPtr control;
        private readonly List<WaitWitness> observed=new List<WaitWitness>();

        internal CrashSupervisor(string dir,bool paused)
        {
            try
            {
                Check(!Directory.Exists(dir),"use a fresh disposable fixture folder");
                Directory.CreateDirectory(dir);
                var si=new ProcessStartInfo(Exe,"--fixture-supervisor "+Quote(dir)+" "+(paused?"bound":"running"));
                si.UseShellExecute=false;si.RedirectStandardOutput=true;si.CreateNoWindow=true;si.WorkingDirectory=dir;
                string sys=Environment.GetEnvironmentVariable("SystemRoot");
                Check(!String.IsNullOrEmpty(sys),"Windows system root not available");
                si.EnvironmentVariables.Clear();
                si.EnvironmentVariables["PATH"]=Path.Combine(sys,"System32");
                si.EnvironmentVariables["SystemRoot"]=sys;si.EnvironmentVariables["WINDIR"]=sys;
                si.EnvironmentVariables["TEMP"]=dir;si.EnvironmentVariables["TMP"]=dir;
                supervisor=Process.Start(si);
                Check(supervisor!=null,"no handle for exact owned supervisor");
                control=supervisor.Handle; // Kept from our own Process.Start, never reopened by PID.
                Check(GetProcessId(control)==(uint)supervisor.Id&&!Exited(control),"supervisor identity not live");
                var line=supervisor.StandardOutput.ReadLineAsync();
                Check(line.Wait(10000)&&line.Result!=null,"own supervisor did not publish proof within deadline");
                var records=line.Result.Split('|');
                Check(records.Length>=2&&records[0]==(paused?"BOUND":"READY"),"wrong startup proof state");
                foreach(var record in records.Skip(1))
                {
                    var f=record.Split(':');
                    Check(f.Length==4,"unexpected supervisor member record");
                    var witness=new WaitWitness {Role=f[0],Pid=UInt32.Parse(f[2]),Birth=UInt64.Parse(f[3])};
                    Need(DuplicateHandle(control,new IntPtr(Int64.Parse(f[1])),GetCurrentProcess(),out witness.Handle,
                        SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,false,0),"duplicate only a member's query/wait handle");
                    observed.Add(witness);
                    Check(GetProcessId(witness.Handle)==witness.Pid&&Created(witness.Handle)==witness.Birth&&
                        !Exited(witness.Handle),"duplicated member wait handle disagrees with its live proof");
                }
                Check(observed.Count(x=>x.Role=="root")==1&&
                    observed.Count(x=>x.Role=="grandchild")== (paused?0:1)&&
                    observed.Select(x=>x.Pid).Distinct().Count()==observed.Count&&
                    observed.All(x=>x.Role=="root"||x.Role=="grandchild"||x.Role=="conhost.exe")&&
                    (!paused||observed.Count==1)&&!observed.Any(x=>x.Pid==GetProcessId(control)),
                    "supervisor witness set not suitable for crash proof");
                Console.WriteLine("Startup="+records[0]+"; Supervisor="+GetProcessId(control)+"@"+Created(control)+
                    "; OwnedMembers="+String.Join(",",observed.Select(x=>x.Identity)));
            }
            catch { Dispose();throw; }
        }

        internal bool Disjoint(CrashSupervisor other)
        {
            return control!=other.control&&!observed.Select(x=>x.Pid).Intersect(other.observed.Select(x=>x.Pid)).Any()&&
                !observed.Any(x=>x.Pid==GetProcessId(other.control))&&!other.observed.Any(x=>x.Pid==GetProcessId(control));
        }

        internal void CheckAlive()
        {
            Check(!Exited(control)&&observed.All(x=>!Exited(x.Handle)),"supervisor or an observed peer exited");
        }

        internal void CrashAndConfirm(string label)
        {
            CheckAlive();
            var elapsed=Stopwatch.StartNew();
            // Crash only the exact disposable supervisor. No explicit Stop(), TerminateJobObject,
            // signal to a member, or Job handle in this launcher. The OS must perform last-close cleanup.
            Need(TerminateProcess(control,TestCrashExit),"terminate exact owned disposable supervisor");
            Check(Exited(control,5000)&&ExitCode(control)==TestCrashExit,"forced supervisor termination not proven");
            foreach(var witness in observed)
            {
                var remaining=5000-elapsed.ElapsedMilliseconds;
                Check(remaining>=0&&Exited(witness.Handle,(uint)remaining),"owned wait handle not signaled: "+witness.Identity);
                uint code=ExitCode(witness.Handle);
                Check(code!=29&&code!=31,"fixture reached natural timeout instead of crash cleanup: "+witness.Identity);
            }
            Console.WriteLine(label+"; SupervisorExit="+ExitCode(control)+"; ClosedAfterMs="+elapsed.ElapsedMilliseconds+
                "; ObservedExits="+String.Join(",",observed.Select(x=>x.Identity+"="+ExitCode(x.Handle))));
        }

        public void Dispose()
        {
            try
            {
                if(control!=IntPtr.Zero&&!Exited(control))
                {
                    if(!TerminateProcess(control,TestCrashExit))
                        Check(Exited(control),"could not close the exact fixture supervisor");
                    Check(Exited(control,5000),"fixture supervisor still running on dispose");
                }
                foreach(var witness in observed)
                    Check(Exited(witness.Handle,5000),"unconfirmed fixture cleanup: "+witness.Identity);
            }
            finally
            {
                foreach(var witness in observed)witness.Dispose();
                if(supervisor!=null)supervisor.Dispose();
            }
        }
    }

    private static int Supervisor(string dir,string state)
    {
        bool paused=state=="bound";
        string basename=Path.GetFileName(dir);
        Check((paused&&basename=="crash-startup"||state=="running"&&(basename=="crash-a"||basename=="crash-peer"))&&
            String.Equals(Path.GetDirectoryName(Path.GetFullPath(dir)),Path.GetDirectoryName(Exe),StringComparison.OrdinalIgnoreCase),
            "supervisor only accepts exact disposable subdirectories beside this fixture");
        using(var owned=new Owned(dir,paused,true))
        {
            if(!paused)owned.WaitForGrand();
            owned.PublishCrashWitnesses(paused);
        }
        return 1;
    }

    private static int CrashFixture(string dir)
    {
        Console.WriteLine("HostInheritedJob="+Member(GetCurrentProcess(),IntPtr.Zero));
        var startup=Path.Combine(dir,"crash-startup");
        using(var preResume=new CrashSupervisor(startup,true))
        {
            preResume.CrashAndConfirm("BeforeResumeCrash");
            Check(Directory.GetFiles(startup).Length==0,"suspended fixture ran its child/grandchild code");
        }
        using(var peer=new CrashSupervisor(Path.Combine(dir,"crash-peer"),false))
        using(var target=new CrashSupervisor(Path.Combine(dir,"crash-a"),false))
        {
            Check(target.Disjoint(peer),"private Job witness sets overlap");
            peer.CheckAlive();
            target.CrashAndConfirm("RunningTargetCrash");
            peer.CheckAlive();
            Console.WriteLine("DisjointPeerUnaffected=true");
            peer.CrashAndConfirm("PeerCleanup");
        }
        return 0;
    }

    private static int Main(string[] args)
    {
        if(args.Length==3&&args[0]=="--fixture-child")return Child(args[1],args[2]);
        if(args.Length==3&&args[0]=="--fixture-grandchild")
        {Thread.Sleep(args[2].StartsWith("n34-",StringComparison.Ordinal)?35000:15000);return 31;}
        try
        {
            Check(IntPtr.Size==8&&Marshal.SizeOf(typeof(StartupInfo))==104&&
                Marshal.SizeOf(typeof(StartupInfoEx))==112&&Marshal.SizeOf(typeof(ProcessInfo))==24,
                "run the standalone Windows x64 fixture only");
            if(args.Length==3&&args[0]=="--fixture-supervisor")return Supervisor(args[1],args[2]);
            string dir=Path.GetDirectoryName(Exe);
            if(args.Length==1&&args[0]=="--crash-test")return CrashFixture(dir);
            if(args.Length==1&&args[0]=="--adapter-fixture")return AdapterFixture(dir);
            if(args.Length==1&&args[0]=="--offline-version")return OfflineVersion(dir,true);
            if(args.Length==1&&args[0]=="--fixture-version-probe")return OfflineVersion(dir,false);
            if(args.Length==1&&args[0]=="--fixture-version-child")return VersionFixtureChild();
            Check(args.Length==0,"unrecognized fixed experiment mode");
            string a=Path.Combine(dir,"tree-a"), b=Path.Combine(dir,"tree-b");
            Check(!Directory.Exists(a)&&!Directory.Exists(b),"use a fresh disposable fixture folder");
            Directory.CreateDirectory(a);Directory.CreateDirectory(b);
            Console.WriteLine("HostInheritedJob="+Member(GetCurrentProcess(),IntPtr.Zero));
            using(var one=new Owned(a))
            using(var two=new Owned(b))
            {
                one.WaitForGrand();two.WaitForGrand();
                Check(!one.Contains(two.Root)&&!one.Contains(two.Grand)&&!two.Contains(one.Root)&&!two.Contains(one.Grand),
                    "isolated jobs share a fixture handle");
                var beforeB=two.LiveMemberIds();
                Check(!one.LiveMemberIds().Intersect(beforeB).Any(),"private Job memberships overlap");
                Console.WriteLine("ContainedBeforeResume=true; TreeAActive="+one.Active()+"; TreeBActive="+two.Active());
                Console.WriteLine("TreeAKnownMembers="+one.KnownMembers());
                Console.WriteLine("TreeBKnownMembers="+two.KnownMembers());
                Check(!one.ConfirmClosed(75)&&!two.ConfirmClosed(75),"live handles falsely counted closed");
                one.LetFixtureRootExit();
                Check(Exited(one.Root,5000)&&ExitCode(one.Root)==17,"owned root did not exit deliberately");
                Check(one.Active()>0&&!Exited(one.Grand)&&!one.ConfirmClosed(75),"root exit mistaken for tree closure");
                Console.WriteLine("RootOnlyCloseRejected=true; TreeAActiveAfterRootExit="+one.Active());
                one.Stop();one.Stop(); // Repeated request is sticky.
                Check(one.ConfirmClosed(5000)&&ExitCode(one.Grand)==73,"owned grandchild closure not proven");
                Check(new HashSet<uint>(beforeB).SetEquals(two.LiveMemberIds())&&!Exited(two.Root)&&!Exited(two.Grand),"other owned fixture tree affected");
                Console.WriteLine("TreeAJobEmpty="+one.Active()+"; TreeAGrandExit="+ExitCode(one.Grand)+"; TreeBUnaffected="+two.Active());
                two.Stop();
                Check(two.ConfirmClosed(5000)&&ExitCode(two.Root)==73&&ExitCode(two.Grand)==73,"direct tree shutdown not proven");
                Console.WriteLine("TreeBJobEmpty="+two.Active()+"; TreeBRootExit="+ExitCode(two.Root)+"; TreeBGrandExit="+ExitCode(two.Grand));
            }
            return 0;
        }
        catch(Exception error){Console.Error.WriteLine(error.GetType().Name+": "+error.Message);return 1;}
    }
}
