# 生成 OfferForge 快捷方式（项目目录 + 开始菜单），并写入 AppUserModelID，
# 让任务栏上固定的图标和 Edge 应用窗口合并成同一个按钮。
#
#   powershell -ExecutionPolicy Bypass -File tools\make_shortcuts.ps1
#
# 重新生成后，任务栏上旧的固定项需要「取消固定」再从开始菜单重新固定一次。

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$appId = "OfferForge.App"   # 与 launcher.pyw 里的 APP_ID 保持一致
$icon = Join-Path $root "assets\offerlib-cards.ico"
$launcher = Join-Path $root "launcher.pyw"

$pyw = (Get-Command pythonw.exe -ErrorAction SilentlyContinue).Source
if (-not $pyw) {
  $py = (Get-Command python.exe -ErrorAction Stop).Source
  $pyw = Join-Path (Split-Path $py) "pythonw.exe"
}
if (-not (Test-Path $pyw)) { throw "找不到 pythonw.exe" }

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class ShortcutMaker {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class CShellLink {}

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
  interface IShellLinkW {
    void GetPath(IntPtr a, int b, IntPtr c, int d);
    void GetIDList(out IntPtr p);
    void SetIDList(IntPtr p);
    void GetDescription(IntPtr a, int b);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetWorkingDirectory(IntPtr a, int b);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetArguments(IntPtr a, int b);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetHotkey(out short h);
    void SetHotkey(short h);
    void GetShowCmd(out int c);
    void SetShowCmd(int c);
    void GetIconLocation(IntPtr a, int b, out int c);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string s, int i);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string s, int r);
    void Resolve(IntPtr h, int f);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string s);
  }

  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct PROPERTYKEY { public Guid fmtid; public uint pid; }

  [StructLayout(LayoutKind.Sequential)]
  struct PROPVARIANT { public ushort vt; public ushort r1, r2, r3; public IntPtr p; public IntPtr pad; }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  interface IPropertyStore {
    void GetCount(out uint c);
    void GetAt(uint i, out PROPERTYKEY k);
    void GetValue(ref PROPERTYKEY k, out PROPVARIANT v);
    void SetValue(ref PROPERTYKEY k, ref PROPVARIANT v);
    void Commit();
  }

  public static void Create(string lnk, string target, string args, string workDir, string icon, string desc, string appId) {
    var link = (IShellLinkW)new CShellLink();
    link.SetPath(target);
    link.SetArguments(args);
    link.SetWorkingDirectory(workDir);
    link.SetIconLocation(icon, 0);
    link.SetDescription(desc);
    if (!string.IsNullOrEmpty(appId)) {
      var store = (IPropertyStore)link;
      var key = new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
      var str = Marshal.StringToCoTaskMemUni(appId);
      var v = new PROPVARIANT { vt = 31, p = str };
      store.SetValue(ref key, ref v);
      store.Commit();
      Marshal.FreeCoTaskMem(str);
    }
    ((IPersistFile)link).Save(lnk, true);
  }
}
"@

$startMenu = [Environment]::GetFolderPath("Programs")
$open = @{ args = "`"$launcher`""; desc = "打开 OfferForge 求职与成长工作台"; id = $appId }
$stop = @{ args = "`"$launcher`" --stop"; desc = "停止 OfferForge 后台服务"; id = "OfferForge.Stop" }

foreach ($item in @(
    @{ path = Join-Path $root "OfferForge.lnk"; cfg = $open },
    @{ path = Join-Path $startMenu "OfferForge.lnk"; cfg = $open },
    @{ path = Join-Path $root "停止 OfferForge.lnk"; cfg = $stop })) {
  [ShortcutMaker]::Create($item.path, $pyw, $item.cfg.args, $root, $icon, $item.cfg.desc, $item.cfg.id)
  Write-Host "已生成 $($item.path)"
}
