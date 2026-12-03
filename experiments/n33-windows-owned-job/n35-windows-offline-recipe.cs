// N35 isolated Windows native recipe; compile alongside owned-job-fixture.cs. Not runtime or installer code.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static partial class OwnedJobFixture
{
    private const int OfficialSize=55470800;
    private const string OfficialHash="555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113";
    private const string OfficialName="cloudflared-windows-amd64.exe";
    private const string OfficialVersion="cloudflared version 2026.11.2";
    private const string FixtureVersion="EXPLICIT-INERT-FIXTURE-VERSION";
    private const uint OPEN_EXISTING=3, GENERIC_READ=0x80000000, FILE_READ_ATTRIBUTES=0x80,
        OPEN_REPARSE_POINT=0x00200000, BACKUP_SEMANTICS=0x02000000;
    [DllImport("kernel32.dll",ExactSpelling=true,SetLastError=true,CharSet=CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr sa,uint creation,uint flags,IntPtr template);
    [DllImport("kernel32.dll",ExactSpelling=true,SetLastError=true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle file,int kind,[Out] uint[] attrs,uint bytes);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);

    private static void CheckPathHandle(SafeFileHandle file,bool directory)
    {
        Need(!file.IsInvalid,"open local recipe identity");
        var pair=new uint[2];
        Need(GetFileInformationByHandleEx(file,9,pair,8),"verify open recipe object attributes");
        Check(((pair[0]&0x10)!=0)==directory&&(pair[0]&0x400)==0,"recipe object is not a regular local path");
    }

    private sealed class OfflineRecipe : IDisposable
    {
        private readonly List<SafeFileHandle> ancestors=new List<SafeFileHandle>();
        private SafeFileHandle binary;
        private FileStream input,output;
        private IntPtr stdio;
        private string ownedScratch;
        internal readonly string Application;
        internal readonly StringBuilder Command;
        internal OfflineRecipe(string lab,string run,bool official)
        {
            try
            {
                lab=Path.GetFullPath(lab);
                var volume=Path.GetPathRoot(lab);
                Check(volume.Length==3&&volume[1]==':'&&volume[2]=='\\'&&
                    new DriveInfo(volume).DriveType==DriveType.Fixed,"use an isolated local fixed-drive lab");
                string part=volume;
                foreach(var component in lab.Substring(volume.Length).Split(new[]{'\\'},StringSplitOptions.RemoveEmptyEntries))
                {
                    part=Path.Combine(part,component);
                    var held=CreateFileW(part,FILE_READ_ATTRIBUTES,3,IntPtr.Zero,OPEN_EXISTING,
                        OPEN_REPARSE_POINT|BACKUP_SEMANTICS,IntPtr.Zero); // keep delete sharing disabled
                    ancestors.Add(held);CheckPathHandle(held,true);
                }
                Application=official?Path.Combine(lab,OfficialName):Exe;
                binary=CreateFileW(Application,GENERIC_READ,1,IntPtr.Zero,OPEN_EXISTING,OPEN_REPARSE_POINT,IntPtr.Zero);
                CheckPathHandle(binary,false);
                // Hash the exact locked handle and keep it through process creation; do not reopen after verifying.
                if(official)
                    using(var stream=new FileStream(new SafeFileHandle(binary.DangerousGetHandle(),false),FileAccess.Read))
                    {
                        Check(stream.Length==OfficialSize,"official asset length mismatch");
                        using(var sha=SHA256.Create())
                            Check(String.Equals(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-",""),
                                OfficialHash,StringComparison.OrdinalIgnoreCase),"official asset SHA-256 mismatch");
                    }
                // Do not touch a lab child path before accepting all local path handles and the asset.
                Check(!Directory.Exists(run),"fresh offline version scratch required");
                Directory.CreateDirectory(run);
                ownedScratch=run;
                var stdin=Path.Combine(run,"stdin.empty");
                using(File.Create(stdin)){}
                input=new FileStream(stdin,FileMode.Open,FileAccess.Read,FileShare.Read);
                output=new FileStream(Path.Combine(run,"version.out"),FileMode.CreateNew,FileAccess.ReadWrite,FileShare.ReadWrite);
                Command=new StringBuilder(Quote(Application)+(official?" --version":" --fixture-version-child"));
            }
            catch { Dispose();throw; }
        }
        internal void AttachOutput(IntPtr list,ref StartupInfo si)
        {
            var read=input.SafeFileHandle.DangerousGetHandle();
            var write=output.SafeFileHandle.DangerousGetHandle();
            Need(SetHandleInformation(read,1,1)&&SetHandleInformation(write,1,1),"prepare explicit stdio inheritance");
            stdio=Marshal.AllocHGlobal(IntPtr.Size*2);
            Marshal.WriteIntPtr(stdio,0,read);Marshal.WriteIntPtr(stdio,IntPtr.Size,write);
            Need(UpdateProcThreadAttribute(list,0,new IntPtr(0x00020002),stdio,
                new UIntPtr((uint)(IntPtr.Size*2)),IntPtr.Zero,IntPtr.Zero),"allow only isolated stdin/output handles");
            si.dwFlags=0x100;si.hStdInput=read;si.hStdOutput=write;si.hStdError=write;
        }
        internal string VerifiedOutput(bool official)
        {
            Check(output.Length>0&&output.Length<=4096,"offline version output was missing or outside its test cap");
            output.Seek(0,SeekOrigin.Begin);
            using(var reader=new StreamReader(output,Encoding.UTF8,false,1024,true))
            {
                var text=reader.ReadToEnd().Trim();
                if(official)
                    Check(text==OfficialVersion||text.StartsWith(OfficialVersion+" (",StringComparison.Ordinal),
                        "pinned binary did not return the expected version");
                else Check(text==FixtureVersion,"missing inert version receipt");
                return text;
            }
        }
        public void Dispose()
        {
            if(stdio!=IntPtr.Zero){Marshal.FreeHGlobal(stdio);stdio=IntPtr.Zero;}
            if(input!=null)input.Dispose();
            if(output!=null)output.Dispose();
            if(binary!=null)binary.Dispose();
            try { if(ownedScratch!=null)Directory.Delete(ownedScratch,true); }
            finally { foreach(var a in ancestors)a.Dispose(); }
        }
    }

    private static int VersionFixtureChild()
    {
        Check(String.IsNullOrEmpty(Environment.GetEnvironmentVariable("TUNNEL_TOKEN"))&&
            String.IsNullOrEmpty(Environment.GetEnvironmentVariable("ALINK_N35_PARENT_SENTINEL"))&&
            Console.In.Read()==-1,"version recipe inherited unexpected input or environment");
        Console.WriteLine(FixtureVersion);
        return 0;
    }

    private static int OfflineVersion(string lab,bool official)
    {
        string run=Path.Combine(lab,"version-"+Guid.NewGuid().ToString("N"));
        using(var recipe=new OfflineRecipe(lab,run,official))
        using(var owned=new Owned(run,version:recipe))
        {
            if(!owned.ConfirmClosed(5000))
            {
                owned.Stop();
                Check(owned.ConfirmClosed(5000),"offline version owned closure unconfirmed");
                throw new TimeoutException("offline version exceeded its execution budget");
            }
            Check(ExitCode(owned.Root)==0,"offline version process returned unsuccessful exit");
            Console.WriteLine(recipe.VerifiedOutput(official));
            Console.WriteLine("CLOSED");
        }
        return 0;
    }

    private static int AdapterFixture(string lab)
    {
        string run=Path.Combine(lab,"adapter-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(run);
        try
        {
            using(var owned=new Owned(run,crashWitnessRun:true))
            {
                owned.WaitForGrand();
                owned.KnownMembers();
                Console.WriteLine("READY");
                var stdin=System.Threading.Tasks.Task.Run(() => Console.In.ReadLine());
                var time=Stopwatch.StartNew();
                while(!stdin.IsCompleted&&!owned.ConfirmClosed(0)&&time.ElapsedMilliseconds<15000)
                    Thread.Sleep(10);
                if(!owned.ConfirmClosed(0))
                {
                    // EOF is owned parent-loss cleanup. Timeout/unknown control also close, never retarget.
                    owned.Stop();
                    if(stdin.IsCompleted&&stdin.Result=="STOP")Console.WriteLine("STOP-ACCEPTED");
                    Check(owned.ConfirmClosed(5000),"adapter Job accounting and process wait proof unconfirmed");
                }
                Console.WriteLine("CLOSED");
            }
            return 0;
        }
        finally { Directory.Delete(run,true); }
    }
}
