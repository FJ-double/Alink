// N37 experiment: compile with the two unchanged N35 Windows fixture sources.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class RestrictedVersionExperiment
{
    private static int Main(string[] args)
    {
        try
        {
            if(args.Length>0)
            {
                Console.Error.WriteLine(args.Length==1&&args[0]=="--offline-version"?
                    "N37 official binary is blocked; no non-fixture execution is allowed.":"Unknown experiment argv; no process was created.");
                return 2;
            }
            OwnedJobFixture.N37RunSuite();
            return 0;
        }
        catch(Exception e){Console.Error.WriteLine(e.GetType().Name+": "+e.Message);return 1;}
    }
}

internal static partial class OwnedJobFixture
{
    private const string N37Name="n37-inert-version.exe";
    private const string N37VersionReady="N37-INERT-VERSION";
    private const string N37HoldReady="N37-INERT-HOLD";
    private enum N37Case { Version,Hold,WrongSid,WrongCount,ProfileUnavailable,AttributeUnavailable }

    [DllImport("userenv.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string name,string label,string description,IntPtr caps,uint count,out IntPtr sid);
    [DllImport("userenv.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern int GetAppContainerFolderPath(string sid,out IntPtr path);
    [DllImport("advapi32.dll",SetLastError=true)]
    private static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
    [DllImport("advapi32.dll",SetLastError=true)]
    private static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr data,uint size,out uint required);
    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);

    [StructLayout(LayoutKind.Sequential)]
    private struct N37Caps { public IntPtr sid,capabilities;public uint count,reserved; }

    private sealed class N37Receipt
    {
        internal bool Job,Profile,ProfileDeleted,Launch,Bound,TokenRead,Resumed,JobEmpty,RootSignaled,MarkerSeen;
        internal int ActualCount=-1;
        internal string Error;
    }

    private static SafeFileHandle N37Lock(string app)
    {
        var pinned=CreateFileW(app,GENERIC_READ,1,IntPtr.Zero,OPEN_EXISTING,OPEN_REPARSE_POINT,IntPtr.Zero);
        try
        {
            CheckPathHandle(pinned,false);
            using(var reader=new FileStream(new SafeFileHandle(pinned.DangerousGetHandle(),false),FileAccess.Read))
            {
                Check(reader.Length==N37FixturePin.Size,"fixture-size-mismatch");
                using(var sha=SHA256.Create())
                    Check(String.Equals(BitConverter.ToString(sha.ComputeHash(reader)).Replace("-",""),
                        N37FixturePin.Sha256,StringComparison.OrdinalIgnoreCase),"fixture-digest-mismatch");
            }
            return pinned; // read sharing only; no verify-then-reopen gap.
        }
        catch { pinned.Dispose();throw; }
    }

    private static T N37Query<T>(IntPtr token,int kind,Func<IntPtr,T> read)
    {
        uint bytes;
        bool first=GetTokenInformation(token,kind,IntPtr.Zero,0,out bytes);
        Check(!first&&Marshal.GetLastWin32Error()==122&&bytes>=4&&bytes<=65536,"restricted token field size");
        var p=Marshal.AllocHGlobal((int)bytes);
        try { Need(GetTokenInformation(token,kind,p,bytes,out bytes),"read actual restricted process token field");return read(p); }
        finally { Marshal.FreeHGlobal(p); }
    }

    private static void N37VerifyToken(IntPtr process,IntPtr sid,N37Case mode,N37Receipt receipt)
    {
        IntPtr token;
        Need(OpenProcessToken(process,8,out token),"query exact suspended process token");
        try
        {
            int type=N37Query(token,8,Marshal.ReadInt32);
            int lowbox=N37Query(token,29,Marshal.ReadInt32);
            var actual=N37Query(token,31,p=>new SecurityIdentifier(Marshal.ReadIntPtr(p)));
            int count=N37Query(token,30,Marshal.ReadInt32);
            receipt.TokenRead=true;receipt.ActualCount=count;
            Check(type==1&&lowbox==1&&count==0&&actual.Equals(new SecurityIdentifier(sid)),
                "Windows did not produce the required primary zero-capability token");
            // Adversarial evidence injection at verification only; Windows always receives zero
            // capabilities and the newly created own SID, never extra privileges or another identity.
            var comparisonSid=mode==N37Case.WrongSid?new SecurityIdentifier(WellKnownSidType.NullSid,null):new SecurityIdentifier(sid);
            int comparisonCount=mode==N37Case.WrongCount?1:count;
            Check(actual.Equals(comparisonSid),"token-sid-mismatch");
            Check(comparisonCount==0,"token-capability-mismatch");
        }
        finally { CloseHandle(token); }
    }

    private static int N37Active(IntPtr job)
    {
        var stats=new byte[48];
        Need(QueryInformationJobObject(job,1,stats,(uint)stats.Length,IntPtr.Zero),"query N37 private Job accounting");
        return BitConverter.ToInt32(stats,40);
    }

    private static string N37ReadMarker(string output)
    {
        using(var input=new FileStream(output,FileMode.Open,FileAccess.Read,FileShare.ReadWrite))
        using(var reader=new StreamReader(input,Encoding.UTF8,true,1024))
        {
            Check(input.Length<=256,"unexpected fixture output size");
            return reader.ReadToEnd().Trim();
        }
    }

    private static void N37GrantOwnFixture(string dir,string app,IntPtr sid)
    {
        var id=new SecurityIdentifier(sid);
        var d=Directory.GetAccessControl(dir);
        d.AddAccessRule(new FileSystemAccessRule(id,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
        Directory.SetAccessControl(dir,d);
        var f=File.GetAccessControl(app);
        f.AddAccessRule(new FileSystemAccessRule(id,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
        File.SetAccessControl(app,f);
    }

    private static N37Receipt N37RunRecipe(string dir,N37Case mode)
    {
        var receipt=new N37Receipt();
        var app=Path.Combine(dir,N37Name);
        var profileName="alink-n37-"+Guid.NewGuid().ToString("N");
        string profileFolder=null;
        IntPtr sid=IntPtr.Zero,job=IntPtr.Zero,attributes=IntPtr.Zero,jobSlot=IntPtr.Zero,caps=IntPtr.Zero,env=IntPtr.Zero,stdio=IntPtr.Zero;
        bool initialized=false;
        var child=new ProcessInfo();
        SafeFileHandle asset=null;
        FileStream output=null,input=null;
        string report=Path.Combine(dir,"private.out");
        try
        {
            asset=N37Lock(app);
            // Verify share denial against owned scratch only, without writing any bytes.
            bool writeBlocked=false;
            try { using(new FileStream(app,FileMode.Open,FileAccess.Write,FileShare.ReadWrite)){} }
            catch(IOException) { writeBlocked=true; }
            bool replacementBlocked=false;
            try { File.Move(app,Path.Combine(dir,"unexpected-replacement.exe")); }
            catch(IOException) { replacementBlocked=true; }
            Check(writeBlocked&&replacementBlocked,"verified fixture asset was not immutable during launch");
            if(mode==N37Case.ProfileUnavailable)throw new InvalidOperationException("simulated-profile-api-unavailable");
            int hr=CreateAppContainerProfile(profileName,"Alink disposable N37","Temporary offline version fixture",IntPtr.Zero,0,out sid);
            Check(hr==0,"profile API failed closed HRESULT=0x"+unchecked((uint)hr).ToString("X8",CultureInfo.InvariantCulture));
            receipt.Profile=true;
            Check(sid!=IntPtr.Zero,"AppContainer profile SID missing");
            IntPtr path;
            Check(GetAppContainerFolderPath(new SecurityIdentifier(sid).Value,out path)==0,"profile folder identity unavailable");
            try { profileFolder=Marshal.PtrToStringUni(path); }
            finally { if(path!=IntPtr.Zero)Marshal.FreeCoTaskMem(path); }
            Check(!String.IsNullOrEmpty(profileFolder)&&Path.IsPathRooted(profileFolder),"invalid owned profile folder");
            N37GrantOwnFixture(dir,app,sid);

            job=CreateJobObjectW(IntPtr.Zero,null);
            Need(job!=IntPtr.Zero,"create N37 unnamed Job");
            receipt.Job=true;
            var setup=new byte[144]; BitConverter.GetBytes(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).CopyTo(setup,16);
            Need(SetInformationJobObject(job,JobObjectExtendedLimitInformation,setup,(uint)setup.Length),"set last-close termination");
            UIntPtr size=UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero,3,0,ref size);
            Check(size.ToUInt64()>0&&size.ToUInt64()<=65536,"unverified process attribute size");
            attributes=Marshal.AllocHGlobal((int)size.ToUInt64());
            Need(InitializeProcThreadAttributeList(attributes,3,0,ref size),"initialize suspended app attrs");
            initialized=true;
            jobSlot=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobSlot,job);
            Need(UpdateProcThreadAttribute(attributes,0,JOB_LIST_ATTRIBUTE,jobSlot,new UIntPtr((uint)IntPtr.Size),
                IntPtr.Zero,IntPtr.Zero),"attach exact private Job at creation");
            int capSize=Marshal.SizeOf(typeof(N37Caps));
            caps=Marshal.AllocHGlobal(capSize);
            Marshal.StructureToPtr(new N37Caps {sid=sid,count=0,capabilities=IntPtr.Zero,reserved=0},caps,false);
            if(mode==N37Case.AttributeUnavailable)throw new InvalidOperationException("simulated-security-attribute-unavailable");
            Need(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x00020009),caps,new UIntPtr((uint)capSize),
                IntPtr.Zero,IntPtr.Zero),"apply zero-capability identity at creation");

            string empty=Path.Combine(dir,"empty.in");
            using(File.Create(empty)){}
            input=new FileStream(empty,FileMode.Open,FileAccess.Read,FileShare.Read);
            output=new FileStream(report,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.ReadWrite);
            var hi=input.SafeFileHandle.DangerousGetHandle();var ho=output.SafeFileHandle.DangerousGetHandle();
            Need(SetHandleInformation(hi,1,1)&&SetHandleInformation(ho,1,1),"prepare allow-listed diagnostics only");
            stdio=Marshal.AllocHGlobal(IntPtr.Size*2);
            Marshal.WriteIntPtr(stdio,0,hi);Marshal.WriteIntPtr(stdio,IntPtr.Size,ho);
            Need(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x00020002),stdio,new UIntPtr((uint)(IntPtr.Size*2)),
                IntPtr.Zero,IntPtr.Zero),"inherit only dedicated diagnostics");
            var si=new StartupInfoEx{Attributes=attributes,Info=new StartupInfo {cb=(uint)Marshal.SizeOf(typeof(StartupInfoEx)),
                dwFlags=0x100,hStdInput=hi,hStdOutput=ho,hStdError=ho}};
            env=CleanEnvironment(dir);
            // Closed recipe enumeration, not caller argv. Never interpolated from a lease or user controls.
            var command=new StringBuilder(Quote(app)+(mode==N37Case.Hold?" --hold":" --version"));
            receipt.Launch=true;
            Need(CreateWithJob(app,command,IntPtr.Zero,IntPtr.Zero,true,
                CREATE_SUSPENDED|EXTENDED_STARTUPINFO_PRESENT|CREATE_UNICODE_ENVIRONMENT|CREATE_NO_WINDOW,
                env,dir,ref si,out child),"create exactly pinned suspended inert fixture");
            Check(Member(child.Process,job)&&N37Active(job)==1,"fixture did not bind atomically to owned Job");
            receipt.Bound=true;
            N37VerifyToken(child.Process,sid,mode,receipt);
            Need(ResumeThread(child.Thread)!=0xffffffff,"resume verified restricted fixture");
            receipt.Resumed=true;
            if(mode==N37Case.Hold)
            {
                var timer=Stopwatch.StartNew();
                while(N37ReadMarker(report)!=N37HoldReady&&!Exited(child.Process)&&timer.ElapsedMilliseconds<5000)Thread.Sleep(12);
                Check(N37ReadMarker(report)==N37HoldReady&&!Exited(child.Process),"owned held fixture not proven alive");
                receipt.MarkerSeen=true;
                Need(TerminateJobObject(job,73),"stop only private owned Job");
                Check(Exited(child.Process,5000)&&ExitCode(child.Process)==73,"stop request did not yield exact root exit");
            }
            else
            {
                Check(Exited(child.Process,5000)&&ExitCode(child.Process)==0,"restricted inert version failed");
                Check(N37ReadMarker(report)==N37VersionReady,"exact restricted version marker missing");
                receipt.MarkerSeen=true;
            }
        }
        catch(Exception error)
        {
            receipt.Error=error.Message;
        }
        finally
        {
            Exception cleanup=null;
            try
            {
                if(child.Process!=IntPtr.Zero)
                {
                    if(!Exited(child.Process))
                    {
                        if(receipt.Resumed)Need(TerminateJobObject(job,79),"terminate only N37 owned Job on failure");
                        else Need(TerminateProcess(child.Process,79),"terminate directly returned never-resumed inert process");
                    }
                    receipt.RootSignaled=Exited(child.Process,5000);
                    Check(receipt.RootSignaled,"exact inert root not signaled after cleanup");
                    if(!receipt.Resumed)Check(!File.Exists(report)||N37ReadMarker(report)=="","suspended fixture unexpectedly ran");
                }
                if(job!=IntPtr.Zero)
                {
                    var deadline=Stopwatch.StartNew();
                    while(N37Active(job)!=0&&deadline.ElapsedMilliseconds<5000)Thread.Sleep(10);
                    receipt.JobEmpty=N37Active(job)==0;
                    Check(receipt.JobEmpty,"N37 positive Job tree close missing");
                }
            }
            catch(Exception error){cleanup=error;}
            finally
            {
                if(initialized)DeleteProcThreadAttributeList(attributes);
                foreach(var h in new[]{attributes,jobSlot,caps,env,stdio})if(h!=IntPtr.Zero)Marshal.FreeHGlobal(h);
                foreach(var h in new[]{child.Process,child.Thread,job})if(h!=IntPtr.Zero)CloseHandle(h);
                if(output!=null)output.Dispose();
                if(input!=null)input.Dispose();
                if(asset!=null)asset.Dispose();
                if(receipt.Profile)
                {
                    int hr=DeleteAppContainerProfile(profileName);
                    var deadline=Stopwatch.StartNew();
                    while(hr==0&&profileFolder!=null&&Directory.Exists(profileFolder)&&deadline.ElapsedMilliseconds<1200)Thread.Sleep(10);
                    receipt.ProfileDeleted=hr==0&&(profileFolder==null||!Directory.Exists(profileFolder));
                    if(!receipt.ProfileDeleted)throw new InvalidOperationException("could not remove own N37 profile "+profileName+
                        " HRESULT=0x"+unchecked((uint)hr).ToString("X8",CultureInfo.InvariantCulture));
                }
                if(sid!=IntPtr.Zero)FreeSid(sid);
            }
            if(cleanup!=null)throw cleanup;
        }
        return receipt;
    }

    private static N37Receipt N37RunCase(string root,N37Case mode,byte[] source,string requestedError=null)
    {
        string dir=Path.Combine(root,"n37-case-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var asset=Path.Combine(dir,N37Name);
        try
        {
            File.WriteAllBytes(asset,source);
            var trace=N37RunRecipe(dir,mode);
            Check(trace.Error==requestedError,"unexpected N37 "+mode+" outcome: "+(trace.Error??"success"));
            Check(!trace.Profile||trace.ProfileDeleted,"N37 case leaked its own profile");
            Check(!trace.Job||trace.JobEmpty,"N37 case lacked positive Job-empty proof");
            Console.WriteLine("N37="+mode+"; Error="+(trace.Error??"none")+"; Launch="+trace.Launch+
                "; AtomicJob="+trace.Bound+"; TokenRead="+trace.TokenRead+"; ActualCaps="+trace.ActualCount+
                "; Resumed="+trace.Resumed+"; Marker="+trace.MarkerSeen+"; RootSignaled="+trace.RootSignaled+
                "; JobEmpty="+trace.JobEmpty+"; ProfileDeleted="+trace.ProfileDeleted);
            return trace;
        }
        finally { Directory.Delete(dir,true); }
    }

    internal static void N37RunSuite()
    {
        Check(IntPtr.Size==8&&Marshal.SizeOf(typeof(N37Caps))==24,"Windows x64 isolated lab only");
        string root=Path.GetDirectoryName(Exe);
        var drive=Path.GetPathRoot(root);
        Check(drive.Length==3&&drive[1]==':'&&new DriveInfo(drive).DriveType==DriveType.Fixed,"fresh local fixed-drive lab required");
        // Lock every actual local ancestor before any fixture asset lookup or scratch writes;
        // no alternate source path is accepted. Only our fresh direct case directories get ACL edits.
        var locks=new List<SafeFileHandle>();
        try
        {
            string part=drive;
            foreach(var segment in root.Substring(drive.Length).Split(new[]{'\\'},StringSplitOptions.RemoveEmptyEntries))
            {
                part=Path.Combine(part,segment);
                var held=CreateFileW(part,FILE_READ_ATTRIBUTES,3,IntPtr.Zero,OPEN_EXISTING,OPEN_REPARSE_POINT|BACKUP_SEMANTICS,IntPtr.Zero);
                locks.Add(held);
                CheckPathHandle(held,true);
            }
            byte[] original;
            using(var pinned=N37Lock(Path.Combine(root,N37Name)))
            using(var input=new FileStream(new SafeFileHandle(pinned.DangerousGetHandle(),false),FileAccess.Read))
            using(var copy=new MemoryStream()){input.Position=0;input.CopyTo(copy);original=copy.ToArray();}
            foreach(var mode in new[]{N37Case.Version,N37Case.Hold})
            {
                var result=N37RunCase(root,mode,original);
                Check(result.Bound&&result.TokenRead&&result.ActualCount==0&&result.Resumed&&result.MarkerSeen&&result.RootSignaled&&
                    result.JobEmpty&&result.ProfileDeleted,"positive N37 composition proof incomplete");
            }
            foreach(var mode in new[]{N37Case.WrongSid,N37Case.WrongCount})
            {
                var trace=N37RunCase(root,mode,original,mode==N37Case.WrongSid?"token-sid-mismatch":"token-capability-mismatch");
                Check(trace.Bound&&trace.TokenRead&&trace.ActualCount==0&&!trace.Resumed&&!trace.MarkerSeen&&
                    trace.RootSignaled&&trace.JobEmpty&&trace.ProfileDeleted,"bad token evidence was not closed pre-resume");
            }
            foreach(var mode in new[]{N37Case.ProfileUnavailable,N37Case.AttributeUnavailable})
            {
                var trace=N37RunCase(root,mode,original,mode==N37Case.ProfileUnavailable?
                    "simulated-profile-api-unavailable":"simulated-security-attribute-unavailable");
                Check(!trace.Launch&&!trace.Resumed&&!trace.MarkerSeen,"unsupported setup fell back to a launch");
                Check(mode==N37Case.ProfileUnavailable?!trace.Profile:trace.JobEmpty&&trace.ProfileDeleted,"unsupported-path cleanup unproven");
            }
            var bad=(byte[])original.Clone();bad[0]^=1;
            foreach(var trace in new[]{
                N37RunCase(root,N37Case.Version,new byte[]{1},"fixture-size-mismatch"),
                N37RunCase(root,N37Case.Version,bad,"fixture-digest-mismatch")})
                Check(!trace.Profile&&!trace.Launch&&!trace.Resumed,"untrusted bytes prompted execution");
        }
        finally { foreach(var held in locks)held.Dispose(); }
        Check(Directory.GetDirectories(root,"n37-case-*").Length==0,"case scratch not cleaned");
        Console.WriteLine("N37Suite=pass; NoOfficialExecution=true; AllCaseScratchRemoved=true");
    }
}
