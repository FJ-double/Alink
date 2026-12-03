// An intentionally inert, test-only fixed command. No networking APIs or subprocess creation.
using System;
using System.Threading;
internal static class N37InertVersion
{
    private static int Main(string[] args)
    {
        if(args.Length!=1||!String.IsNullOrEmpty(Environment.GetEnvironmentVariable("TUNNEL_TOKEN"))||
            !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("ALINK_N37_PARENT_SENTINEL"))||Console.In.Read()!=-1)
            return 12;
        if(args[0]=="--version")
        {
            Console.WriteLine("N37-INERT-VERSION");
            return 0;
        }
        if(args[0]=="--hold")
        {
            Console.WriteLine("N37-INERT-HOLD");
            Console.Out.Flush();
            Thread.Sleep(15000);
            return 31;
        }
        return 11;
    }
}
