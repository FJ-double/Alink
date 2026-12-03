// N36 isolated Windows x64 network-denial fixture. Not an Alink runtime component.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class AppContainerDenialFixture
{
    private const uint CREATE_SUSPENDED=4,CREATE_UNICODE_ENVIRONMENT=0x400,
        EXTENDED_STARTUPINFO_PRESENT=0x80000,CREATE_NO_WINDOW=0x08000000;
    private const uint KILL_ON_JOB_CLOSE=0x2000,WAIT_OBJECT_0=0,WAIT_TIMEOUT=258;
    private const uint TOKEN_QUERY=8;
    private const int TokenIsAppContainer=29,TokenCapabilities=30,TokenAppContainerSid=31;
    private const int EchoOk=43,SocketAccessDenied=10013,SocketTransportTimeout=10060,WrongEcho=76;
    private const string ChildMode="--isolated-loopback-witness";
    private static readonly string SourceExe=Assembly.GetExecutingAssembly().Location;

    [StructLayout(LayoutKind.Sequential)]
    private struct StartInfo {
        public uint cb;
        public IntPtr reserved,desktop,title;
        public uint x,y,xSize,ySize,xChars,yChars,fill,flags;
        public ushort show, bytes;
        public IntPtr reserved2,input,output,error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartInfoEx { public StartInfo plain; public IntPtr attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr process,thread; public uint pid,tid; }
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCaps { public IntPtr sid,capabilities; public uint count,reserved; }

    [DllImport("userenv.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string name,string display,string desc,IntPtr caps,uint count,out IntPtr sid);
    [DllImport("userenv.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern int GetAppContainerFolderPath(string sid,out IntPtr path);
    [DllImport("advapi32.dll",SetLastError=true)]
    private static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
    [DllImport("advapi32.dll",SetLastError=true)]
    private static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr buffer,uint length,out uint required);
    [DllImport("advapi32.dll")]
    private static extern bool EqualSid(IntPtr left,IntPtr right);
    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll",ExactSpelling=true,SetLastError=true,CharSet=CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr security,string name);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool SetInformationJobObject(IntPtr job,int type,byte[] data,uint size);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool QueryInformationJobObject(IntPtr job,int type,[Out] byte[] data,uint size,IntPtr received);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool inside);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,uint flags,ref UIntPtr bytes);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr key,IntPtr value,UIntPtr bytes,IntPtr prev,IntPtr n);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll",ExactSpelling=true,SetLastError=true,CharSet=CharSet.Unicode)]
    private static extern bool CreateProcessW(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,
        uint flags,IntPtr env,string cwd,ref StartInfoEx si,out ProcessInfo proc);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern uint WaitForSingleObject(IntPtr handle,uint wait);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool TerminateJobObject(IntPtr job,uint code);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);

    private static void Need(bool result,string where) { if(!result)throw new Win32Exception(Marshal.GetLastWin32Error(),where); }
    private static void Check(bool result,string where) { if(!result)throw new InvalidOperationException(where); }
    private static void RequireSuccess(int result,string where)
    {
        Check(result==0,where+" HRESULT=0x"+unchecked((uint)result).ToString("X8",CultureInfo.InvariantCulture));
    }

    private sealed class DisposableProfile : IDisposable
    {
        private readonly string name="alink-n36-"+Guid.NewGuid().ToString("N");
        private readonly string folder;
        internal IntPtr Sid { get; private set; }

        internal DisposableProfile()
        {
            IntPtr sid;
            RequireSuccess(CreateAppContainerProfile(name,"Alink disposable network fixture","Temporary test identity",
                IntPtr.Zero,0,out sid),"CreateAppContainerProfile");
            Sid=sid;
            Console.WriteLine("DisposableProfile="+name);
            try
            {
                Check(sid!=IntPtr.Zero,"profile creation did not yield a SID");
                IntPtr path;
                RequireSuccess(GetAppContainerFolderPath(new SecurityIdentifier(sid).Value,out path),"GetAppContainerFolderPath");
                try { folder=Marshal.PtrToStringUni(path); }
                finally { if(path!=IntPtr.Zero)Marshal.FreeCoTaskMem(path); }
                Check(!String.IsNullOrEmpty(folder)&&Path.IsPathRooted(folder),"profile folder identity absent");
            }
            catch { Dispose();throw; }
        }

        public void Dispose()
        {
            try
            {
                RequireSuccess(DeleteAppContainerProfile(name),"DeleteAppContainerProfile "+name);
                var elapsed=Stopwatch.StartNew();
                while(!String.IsNullOrEmpty(folder)&&Directory.Exists(folder)&&elapsed.ElapsedMilliseconds<1000)Thread.Sleep(10);
                Check(String.IsNullOrEmpty(folder)||!Directory.Exists(folder),"profile directory remained after API deletion: "+name);
                Console.WriteLine("DisposableProfileDeleted="+name);
            }
            finally { if(Sid!=IntPtr.Zero){FreeSid(Sid);Sid=IntPtr.Zero;} }
        }
    }

    private static IntPtr TokenData(IntPtr token,int kind)
    {
        uint bytes;
        bool first=GetTokenInformation(token,kind,IntPtr.Zero,0,out bytes);
        Check(!first&&Marshal.GetLastWin32Error()==122&&bytes>=4&&bytes<=65536,"invalid token info sizing ("+kind+")");
        IntPtr buf=Marshal.AllocHGlobal((int)bytes);
        try { Need(GetTokenInformation(token,kind,buf,bytes,out bytes),"query token field "+kind); return buf; }
        catch { Marshal.FreeHGlobal(buf);throw; }
    }

    private static void VerifyToken(IntPtr process,IntPtr expectedSid)
    {
        IntPtr token,buf=IntPtr.Zero;
        Need(OpenProcessToken(process,TOKEN_QUERY,out token),"open token of exact suspended child");
        try
        {
            buf=TokenData(token,TokenIsAppContainer);
            int inside=Marshal.ReadInt32(buf);
            Check(inside==(expectedSid==IntPtr.Zero?0:1),"actual process AppContainer flag mismatch");
            if(expectedSid==IntPtr.Zero){Console.WriteLine("OrdinaryTokenVerified=true");return;}
            Marshal.FreeHGlobal(buf);buf=IntPtr.Zero;
            buf=TokenData(token,TokenAppContainerSid);
            var actual=Marshal.ReadIntPtr(buf);
            Check(actual!=IntPtr.Zero&&EqualSid(actual,expectedSid),"actual AppContainer SID mismatch");
            Marshal.FreeHGlobal(buf);buf=IntPtr.Zero;
            buf=TokenData(token,TokenCapabilities);
            Check(Marshal.ReadInt32(buf)==0,"actual AppContainer token has capabilities");
            Console.WriteLine("RestrictedTokenVerified=true; AppContainer=true; ExactSid=true; CapabilityCount=0");
        }
        finally { if(buf!=IntPtr.Zero)Marshal.FreeHGlobal(buf);CloseHandle(token); }
    }

    private static bool Exited(IntPtr process,uint wait=0)
    {
        uint result=WaitForSingleObject(process,wait);
        if(result==WAIT_OBJECT_0)return true;
        if(result==WAIT_TIMEOUT)return false;
        throw new Win32Exception(Marshal.GetLastWin32Error(),"wait exact fixture process");
    }

    private static int Active(IntPtr job)
    {
        var b=new byte[48];
        Need(QueryInformationJobObject(job,1,b,(uint)b.Length,IntPtr.Zero),"query private Job accounting");
        return BitConverter.ToInt32(b,40);
    }

    private static uint RunOwned(string exe,string dir,int port,string marker,IntPtr expectedSid)
    {
        IntPtr job=CreateJobObjectW(IntPtr.Zero,null);
        Need(job!=IntPtr.Zero,"create unnamed Job");
        ProcessInfo child=new ProcessInfo();
        bool resume=false,initialized=false;
        IntPtr list=IntPtr.Zero,slot=IntPtr.Zero,security=IntPtr.Zero,env=IntPtr.Zero,stdio=IntPtr.Zero;
        FileStream input=null,output=null;
        var diagnostic="trace-"+Guid.NewGuid().ToString("N");
        try
        {
            var limits=new byte[144];BitConverter.GetBytes(KILL_ON_JOB_CLOSE).CopyTo(limits,16);
            Need(SetInformationJobObject(job,9,limits,(uint)limits.Length),"set last-close Job limit");
            var attrCount=expectedSid==IntPtr.Zero?2:3;
            UIntPtr bytes=UIntPtr.Zero;
            bool first=InitializeProcThreadAttributeList(IntPtr.Zero,attrCount,0,ref bytes);
            Check(!first&&Marshal.GetLastWin32Error()==122&&bytes.ToUInt64()<=65536&&bytes.ToUInt64()>0,"invalid process attribute sizing");
            list=Marshal.AllocHGlobal((int)bytes.ToUInt64());
            slot=Marshal.AllocHGlobal(IntPtr.Size);
            Need(InitializeProcThreadAttributeList(list,attrCount,0,ref bytes),"initialize attributes");
            initialized=true;
            Marshal.WriteIntPtr(slot,job);
            Need(UpdateProcThreadAttribute(list,0,new IntPtr(0x0002000D),slot,new UIntPtr((uint)IntPtr.Size),
                IntPtr.Zero,IntPtr.Zero),"bind exact Job at process creation");
            if(expectedSid!=IntPtr.Zero)
            {
                int size=Marshal.SizeOf(typeof(SecurityCaps));
                security=Marshal.AllocHGlobal(size);
                Marshal.StructureToPtr(new SecurityCaps{sid=expectedSid,capabilities=IntPtr.Zero,count=0,reserved=0},security,false);
                Need(UpdateProcThreadAttribute(list,0,new IntPtr(0x00020009),security,new UIntPtr((uint)size),
                    IntPtr.Zero,IntPtr.Zero),"bind zero-capability AppContainer at process creation");
            }
            string sys=Environment.GetEnvironmentVariable("SystemRoot");
            Check(!String.IsNullOrEmpty(sys),"no trusted Windows system root");
            env=Marshal.StringToHGlobalUni("ALINK_N36_WITNESS_MARKER="+marker+"\0ALINK_N36_WITNESS_PORT="+port+
                "\0APPDATA="+dir+"\0LOCALAPPDATA="+dir+"\0SystemRoot="+sys+"\0TEMP="+dir+"\0TMP="+dir+
                "\0USERPROFILE="+dir+"\0WINDIR="+sys+"\0\0");
            // Inherit only a pre-opened empty input and a fresh status-file handle. The lowbox
            // account still receives no write ACL, and no socket or wider parent handle is inherited.
            var inputPath=Path.Combine(dir,diagnostic+".in");
            using(File.Create(inputPath)){}
            input=new FileStream(inputPath,FileMode.Open,FileAccess.Read,FileShare.Read);
            output=new FileStream(Path.Combine(dir,diagnostic+".out"),FileMode.CreateNew,FileAccess.ReadWrite,FileShare.ReadWrite);
            var hin=input.SafeFileHandle.DangerousGetHandle();
            var hout=output.SafeFileHandle.DangerousGetHandle();
            Need(SetHandleInformation(hin,1,1)&&SetHandleInformation(hout,1,1),"prepare diagnostic input/output handles");
            stdio=Marshal.AllocHGlobal(IntPtr.Size*2);
            Marshal.WriteIntPtr(stdio,0,hin);Marshal.WriteIntPtr(stdio,IntPtr.Size,hout);
            Need(UpdateProcThreadAttribute(list,0,new IntPtr(0x00020002),stdio,new UIntPtr((uint)(IntPtr.Size*2)),
                IntPtr.Zero,IntPtr.Zero),"permit only the exact diagnostic handles");
            var startup=new StartInfoEx {attributes=list,plain=new StartInfo {cb=(uint)Marshal.SizeOf(typeof(StartInfoEx)),
                flags=0x100,input=hin,output=hout,error=hout}};
            Check(!exe.Contains("\""),"unsafe lab executable path");
            var cmd=new StringBuilder("\""+exe+"\" "+ChildMode);
            Need(CreateProcessW(exe,cmd,IntPtr.Zero,IntPtr.Zero,true,
                CREATE_SUSPENDED|EXTENDED_STARTUPINFO_PRESENT|CREATE_UNICODE_ENVIRONMENT|CREATE_NO_WINDOW,
                env,dir,ref startup,out child),"create exact suspended fixture workload");
            bool inJob;
            Need(IsProcessInJob(child.process,job,out inJob),"check atomic private Job membership");
            Check(inJob&&Active(job)==1,"pre-resume private Job not proven");
            VerifyToken(child.process,expectedSid);
            Need(ResumeThread(child.thread)!=0xffffffff,"resume verified child");
            resume=true;
            Check(Exited(child.process,expectedSid==IntPtr.Zero?5000u:26000u),"fixture workload exceeded bounded lifetime");
            var elapsed=Stopwatch.StartNew();
            while(Active(job)!=0&&elapsed.ElapsedMilliseconds<1000)Thread.Sleep(10);
            Check(Active(job)==0,"private Job tree is not closed");
            uint code;
            Need(GetExitCodeProcess(child.process,out code),"read exact completed workload result");
            Console.WriteLine("OwnedJobEmpty=true; FixtureExit="+code);
            return code;
        }
        finally
        {
            try
            {
                if(child.process!=IntPtr.Zero&&!Exited(child.process))
                {
                    if(resume)Need(TerminateJobObject(job,79),"terminate only the owned test Job");
                    else Need(TerminateProcess(child.process,79),"terminate directly returned suspended workload");
                    Check(Exited(child.process,5000),"disposable workload closure not confirmed");
                }
            }
            finally
            {
                if(initialized)DeleteProcThreadAttributeList(list);
                foreach(var ptr in new[]{env,security,slot,list,stdio})if(ptr!=IntPtr.Zero)Marshal.FreeHGlobal(ptr);
                if(child.thread!=IntPtr.Zero)CloseHandle(child.thread);
                if(child.process!=IntPtr.Zero)CloseHandle(child.process);
                CloseHandle(job);
                if(input!=null)input.Dispose();
                if(output!=null)
                {
                    using(output)
                    {
                        if(output.Length<=4096)
                        {
                            output.Position=0;
                            using(var reader=new StreamReader(output,Encoding.UTF8,false,1024,true))
                                Console.WriteLine("ChildTrace="+reader.ReadToEnd().Trim().Replace("\r","").Replace("\n","; "));
                        }
                    }
                }
            }
        }
    }

    private static int Workload()
    {
        Console.WriteLine("inert-workload-started");Console.Out.Flush();
        string str=Environment.GetEnvironmentVariable("ALINK_N36_WITNESS_MARKER");
        IPAddress host=IPAddress.Loopback; // fixed 127.0.0.1; no names, external IPs or caller address parameters
        ushort port;Guid marker;
        Check(Guid.TryParseExact(str,"N",out marker)&&
            UInt16.TryParse(Environment.GetEnvironmentVariable("ALINK_N36_WITNESS_PORT"),out port)&&port>0,
            "no disposable loopback witness");
        port=UInt16.Parse(Environment.GetEnvironmentVariable("ALINK_N36_WITNESS_PORT"),CultureInfo.InvariantCulture);
        using(var socket=new Socket(AddressFamily.InterNetwork,SocketType.Stream,ProtocolType.Tcp))
        {
            try
            {
                // A wedged connect is killed through the exact owned Job by the parent; the
                // native connect result is returned to the parent, never a harness deadline.
                Console.WriteLine("loopback-connect-attempt");Console.Out.Flush();
                socket.Connect(new IPEndPoint(host,port));
            }
            catch(SocketException error)
            {
                Console.WriteLine("connect-native-error="+error.NativeErrorCode);Console.Out.Flush();
                return error.NativeErrorCode;
            }
            socket.ReceiveTimeout=2500;
            socket.SendTimeout=1000;
            var data=Encoding.ASCII.GetBytes(str);
            Check(socket.Send(data)==data.Length,"incomplete test marker write");
            var reply=new byte[1];
            return socket.Receive(reply)==1&&reply[0]==0x56?EchoOk:WrongEcho;
        }
    }

    private static void VerifyOrdinaryEcho(string label,TcpListener listener,string exe,string dir,int port,string marker)
    {
        // Start only a bounded in-memory accept on the exact same listener used by the restricted test.
        var task=System.Threading.Tasks.Task.Run(() => {
            using(var client=listener.AcceptTcpClient())
            using(var stream=client.GetStream())
            {
                client.ReceiveTimeout=1800;client.SendTimeout=1800;
                var buffer=new byte[32];int length=0;
                while(length<buffer.Length)
                {
                    int count=stream.Read(buffer,length,buffer.Length-length);
                    Check(count>0,"ordinary echo was incomplete");
                    length+=count;
                }
                Check(Encoding.ASCII.GetString(buffer)==marker,"ordinary witness marker mismatch");
                stream.WriteByte(0x56);
            }
        });
        Check(RunOwned(exe,dir,port,marker,IntPtr.Zero)==EchoOk&&task.Wait(4500),label+" ordinary echo not proven");
        Console.WriteLine(label+"=true");
    }

    private static void SetFixtureReadExecute(string dir,string exe,IntPtr containerSid)
    {
        var sid=new SecurityIdentifier(containerSid);
        var dacl=Directory.GetAccessControl(dir);
        dacl.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
        Directory.SetAccessControl(dir,dacl);
        var facl=File.GetAccessControl(exe);
        facl.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
        File.SetAccessControl(exe,facl);
    }

    private static int Main(string[] args)
    {
        try
        {
            if(args.Length==1&&args[0]==ChildMode)return Workload();
            Check(args.Length==0&&IntPtr.Size==8&&Marshal.SizeOf(typeof(StartInfoEx))==112&&
                Marshal.SizeOf(typeof(ProcessInfo))==24&&Marshal.SizeOf(typeof(SecurityCaps))==24,
                "run this disposable fixture on Windows x64");
            var root=Path.GetDirectoryName(SourceExe);
            var volume=Path.GetPathRoot(root);
            Check(volume.Length==3&&volume[1]==':'&&new DriveInfo(volume).DriveType==DriveType.Fixed,
                "run only in an isolated local fixed-drive lab");
            var dir=Path.Combine(root,"witness-"+Guid.NewGuid().ToString("N"));
            Check(!Directory.Exists(dir),"expected fresh witness lab");
            Directory.CreateDirectory(dir);
            var listener=new TcpListener(IPAddress.Loopback,0);
            try
            {
                string exe=Path.Combine(dir,"inert-witness.exe");
                File.Copy(SourceExe,exe);
                listener.ExclusiveAddressUse=true;
                listener.Start(2);
                int port=((IPEndPoint)listener.LocalEndpoint).Port;
                string marker=Guid.NewGuid().ToString("N");
                using(var profile=new DisposableProfile())
                {
                    SetFixtureReadExecute(dir,exe,profile.Sid);
                    VerifyOrdinaryEcho("OrdinaryBefore",listener,exe,dir,port,marker);
                    Check(!listener.Pending(),"unexpected connection queued before restricted check");
                    uint result=RunOwned(exe,dir,port,marker,profile.Sid);
                    Check(!listener.Pending(),"restricted process made a visible loopback connection");
                    VerifyOrdinaryEcho("OrdinaryAfter",listener,exe,dir,port,marker);
                    // WFP/AppContainer may deny immediately or silently drop packets. Treat a native
                    // timeout as paired denial evidence only after both unchanged listener controls
                    // succeeded, the zero-capability token was proven, and nothing was accepted.
                    Check(result==SocketAccessDenied||result==SocketTransportTimeout,
                        "expected native WSAEACCES=10013 or paired native WSAETIMEDOUT=10060; fixture result="+result);
                    Console.WriteLine("RestrictedLoopbackBlockedNativeCode="+result+"; ListenerConnectionObserved=false");
                }
            }
            finally { listener.Stop();Directory.Delete(dir,true); }
            Console.WriteLine("WitnessLabRemoved=true");
            return 0;
        }
        catch(Exception error){Console.Error.WriteLine(error.GetType().Name+": "+error.Message);return 1;}
    }
}
