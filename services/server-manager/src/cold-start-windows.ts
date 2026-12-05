import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Native Job ownership, not a PID snapshot. No taskkill and no shell interpolation.
 * Contract: https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects
 * The default OS location is deliberately pinned. Nonstandard Windows installs
 * fail closed, not redirected through an inherited SystemRoot. Native acceptance
 * (PowerShell/.NET/nested-job/packaged Bun) remains a required parent gate.
 */
export const WINDOWS_JOB_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class DmrxPreparationJob {
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long UserTime, JobTime; public uint Flags;
    public UIntPtr MinWorking, MaxWorking; public uint ActiveLimit;
    public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO {
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Limits Basic; public IO Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential)] struct Accounting {
    public long UserTime, KernelTime, PeriodUser, PeriodKernel;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
    public uint Size; public string Reserved, Desktop, Title;
    public uint X,Y,XSize,YSize,XChars,YChars,Fill,Flags; public ushort Show, ReservedSize;
    public IntPtr ReservedBytes, Input, Output, Error;
  }
  [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup Base; public IntPtr Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
  [StructLayout(LayoutKind.Sequential)] struct Security { public int Size; public IntPtr Descriptor; public int Inherit; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref Extended info,uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out Accounting info,uint size,IntPtr length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint exit);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint exit);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint exit);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string file,uint access,uint share,ref Security security,uint creation,uint flags,IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder line,IntPtr processSecurity,IntPtr threadSecurity,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx startup,out ProcessInfo info);
  static volatile bool cancelled;
  static void Require(bool value) { if(!value) throw new InvalidOperationException("Native ownership operation failed"); }
  public static void Run(string app,string line,string cwd,string environment,int timeout) {
    IntPtr job=IntPtr.Zero, nul=IntPtr.Zero, attrs=IntPtr.Zero, handles=IntPtr.Zero, env=IntPtr.Zero;
    bool attrsReady=false, assigned=false, created=false, confirmed=false;
    ProcessInfo process=new ProcessInfo();
    var watch=Stopwatch.StartNew();
    try {
      Require(timeout>0 && timeout<=300000);
      job=CreateJobObjectW(IntPtr.Zero,null); Require(job!=IntPtr.Zero);
      Extended limits=new Extended(); limits.Basic.Flags=0x2000; // KILL_ON_JOB_CLOSE; NO breakaway flags.
      Require(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Extended))));
      Security sa=new Security(); sa.Size=Marshal.SizeOf(typeof(Security)); sa.Inherit=1;
      nul=CreateFileW("NUL",0xC0000000,3,ref sa,3,0,IntPtr.Zero); Require(nul!=new IntPtr(-1));
      // Explicit HANDLE_LIST: the child gets only NUL, never the control pipe or Job handle.
      IntPtr size=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
      Require(size!=IntPtr.Zero); attrs=Marshal.AllocHGlobal(size);
      Require(InitializeProcThreadAttributeList(attrs,1,0,ref size)); attrsReady=true;
      handles=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(handles,nul);
      Require(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x20002),handles,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
      StartupEx startup=new StartupEx(); startup.Base.Size=(uint)Marshal.SizeOf(typeof(StartupEx));
      startup.Base.Flags=0x100; startup.Base.Input=nul; startup.Base.Output=nul; startup.Base.Error=nul; startup.Attributes=attrs;
      env=Marshal.StringToHGlobalUni(environment);
      // Suspended before any user code: failure to assign never launches an unowned tool.
      Require(CreateProcessW(app,new StringBuilder(line),IntPtr.Zero,IntPtr.Zero,true,0x08080404,env,cwd,ref startup,out process));
      created=true;
      Require(AssignProcessToJobObject(job,process.Process)); assigned=true;
      cancelled=false;
      var reader=new Thread(delegate() { try { Console.ReadLine(); } finally { cancelled=true; } });
      reader.IsBackground=true; reader.Start(); // CANCEL or EOF means parent ownership ended.
      Require(ResumeThread(process.Thread)!=0xFFFFFFFF);
      Console.WriteLine("OWNED:"+process.Pid); Console.Out.Flush();
      bool terminated=false;
      for(;;) {
        uint exit; Require(GetExitCodeProcess(process.Process,out exit));
        if(!terminated && (cancelled || watch.ElapsedMilliseconds>=timeout || (WaitForSingleObject(process.Process,0)==0 && exit!=0))) {
          Require(TerminateJobObject(job,1)); terminated=true;
        }
        Accounting accounting;
        Require(QueryInformationJobObject(job,1,out accounting,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero));
        if(accounting.ActiveProcesses==0) {
          Require(WaitForSingleObject(process.Process,5000)==0);
          Require(GetExitCodeProcess(process.Process,out exit));
          confirmed=true;
          Console.WriteLine("QUIESCENT:"+exit); Console.Out.Flush();
          return;
        }
        Thread.Sleep(10);
      }
    } finally {
      // If assignment failed, terminate the still-suspended process by its HANDLE.
      if(created && !assigned) { Require(TerminateProcess(process.Process,1)); Require(WaitForSingleObject(process.Process,5000)==0); }
      if(job!=IntPtr.Zero) { if(!confirmed && assigned) TerminateJobObject(job,1); CloseHandle(job); }
      if(process.Thread!=IntPtr.Zero) CloseHandle(process.Thread);
      if(process.Process!=IntPtr.Zero) CloseHandle(process.Process);
      if(nul!=IntPtr.Zero && nul!=new IntPtr(-1)) CloseHandle(nul);
      if(attrsReady) DeleteProcThreadAttributeList(attrs);
      if(attrs!=IntPtr.Zero) Marshal.FreeHGlobal(attrs);
      if(handles!=IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if(env!=IntPtr.Zero) Marshal.FreeHGlobal(env);
    }
  }
}
'@
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::WriteLine('READY')
[Console]::Out.Flush()
# First frame is either launch JSON or a no-launch terminal request.
$request = [Console]::ReadLine()
if ($null -eq $request -or $request -eq 'CANCEL') {
  [Console]::WriteLine('NO-LAUNCH')
  [Console]::Out.Flush()
  exit 0
}
$launch = $request | ConvertFrom-Json
[DmrxPreparationJob]::Run([string]$launch.app,[string]$launch.line,[string]$launch.cwd,[string]$launch.environment,[int]$launch.timeout)
exit 0
} catch { [Console]::WriteLine('UNSAFE'); [Console]::Out.Flush(); exit 70 }
`;

function ownershipError(): Error {
  const error = new Error('Preparation native ownership is unconfirmed; retain lease for manual recovery');
  error.name = 'CleanupError';
  return error;
}

/** Never derive an executable path from inherited SystemRoot/WINDIR or CWD. */
export async function trustedWindowsPowerShell(): Promise<string> {
  const root = 'C:\\Windows';
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR']) {
    if (process.env[key] !== undefined && path.win32.normalize(process.env[key]!).toLowerCase() !== root.toLowerCase()) {
      throw new Error('Preparation requires the approved Windows system location');
    }
  }
  const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const canonical = await fs.promises.realpath(executable);
  if (path.win32.normalize(canonical).toLowerCase() !== executable.toLowerCase()) throw new Error('Redirected Windows launcher refused');
  // This assumes the normal OS ACL trust boundary, not a hostile administrator.
  return executable;
}

function quote(value: string): string {
  if (value.includes('\0')) throw new Error('Invalid preparation argument');
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
}

export async function windowsJobCommand(
  command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  budget: { signal?: AbortSignal; remaining(): number; check(): void },
): Promise<number> {
  budget.check();
  const launcher = await trustedWindowsPowerShell();
  budget.check();
  const child = spawn(launcher, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_JOB_SCRIPT, 'utf16le').toString('base64')], {
    cwd: env.HOME, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let ready = false, sent = false, owned = false, noLaunch = false, quiescent: number | undefined, failed = false;
  let text = '', cancellation: Error | undefined, cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const requestStop = (error: Error) => {
    if (cancellation) return;
    cancellation = error;
    child.stdin?.end('CANCEL\n');
    // No PID tree killer. Closing a killed launcher's sole native Job handle
    // requests kernel teardown, but WITHOUT a receipt we retain the lease.
    cleanupTimer = setTimeout(() => { failed = true; child.kill('SIGKILL'); }, 5_000);
  };
  const abort = () => { const e = new Error('Preparation aborted'); e.name = 'AbortError'; requestStop(e); };
  child.stdin?.on('error', () => { failed = true; });
  child.stdout?.on('data', (chunk: Buffer) => {
    if (failed) return;
    text += chunk.toString('utf8');
    if (Buffer.byteLength(text) > 4096) { failed = true; child.stdin?.end(); child.kill('SIGKILL'); return; }
    for (;;) {
      const end = text.indexOf('\n'); if (end < 0) break;
      const line = text.slice(0, end).replace(/\r$/, ''); text = text.slice(end + 1);
      if (line === 'READY' && !ready) {
        ready = true;
        try { budget.check(); } catch (error) { requestStop(error as Error); }
        if (cancellation) continue; // requestStop already sent CANCEL and EOF.
        sent = true;
        const entries = Object.entries(env).filter((row): row is [string, string] => row[1] !== undefined).sort(([a], [b]) => a.toUpperCase().localeCompare(b.toUpperCase()));
        if (entries.some(([key, value]) => /[=\0]/.test(key) || value.includes('\0'))) { failed = true; child.stdin?.end(); continue; }
        const launch = { app: command, line: [command, ...args].map(quote).join(' '), cwd, environment: entries.map(([key, value]) => `${key}=${value}`).join('\0') + '\0\0', timeout: Math.max(1, Math.floor(budget.remaining())) };
        child.stdin?.write(JSON.stringify(launch) + '\n');
      } else if (line === 'NO-LAUNCH' && ready && !sent && !owned && !noLaunch && cancellation) noLaunch = true;
      else if (/^OWNED:[1-9][0-9]*$/.test(line) && sent && !owned && !noLaunch) owned = true;
      else if (/^QUIESCENT:[0-9]+$/.test(line) && owned && quiescent === undefined) quiescent = Number(line.slice(10));
      else failed = true;
    }
  });
  const closed = new Promise<{ code: number | null }>((resolve) => {
    child.once('error', () => { failed = true; });
    child.once('close', (code) => resolve({ code }));
  });
  budget.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { const e = new Error('Preparation timed out'); e.name = 'TimeoutError'; requestStop(e); }, budget.remaining());
  if (budget.signal?.aborted) abort();
  try {
    const result = await closed;
    if (failed || result.code !== 0 || text.trim()) throw ownershipError();
    // Only the native first-frame branch can confirm NO-LAUNCH. Never infer
    // quiescence from launcher exit or cancellation when launch may be sent.
    if (noLaunch) {
      if (sent || owned || !cancellation) throw ownershipError();
      throw cancellation;
    }
    if (!owned || quiescent === undefined) throw ownershipError();
    if (cancellation) throw cancellation;
    budget.check();
    return quiescent;
  } finally {
    clearTimeout(timer); if (cleanupTimer) clearTimeout(cleanupTimer);
    budget.signal?.removeEventListener('abort', abort);
    child.stdin?.destroy();
  }
}
