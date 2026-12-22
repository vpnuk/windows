param([string]$TunnelName)
$ErrorActionPreference = 'Stop'
try {
    # AmneziaWG rejects a protected config unless the DPAPI blob records the
    # tunnel name. .NET ProtectedData cannot set it, so call Windows directly.
    if ($TunnelName -cnotmatch '^vpnuk-awg-[a-f0-9]{22}$') { throw 'Invalid tunnel name.' }
    $encoded = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($encoded)) { throw 'Missing input.' }
    $plain = [Convert]::FromBase64String($encoded)
    if ($plain.Length -gt 65536) { throw 'Configuration is too large.' }
    Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class VpnukTunnelDpapi {
    [StructLayout(LayoutKind.Sequential)]
    struct Blob { public int Size; public IntPtr Data; }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CryptProtectData(ref Blob input, string description, IntPtr entropy,
        IntPtr reserved, IntPtr prompt, int flags, out Blob output);

    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);

    public static byte[] Protect(byte[] plain, string name) {
        Blob input = new Blob();
        Blob output = new Blob();
        input.Size = plain.Length;
        input.Data = Marshal.AllocHGlobal(plain.Length);
        try {
            Marshal.Copy(plain, 0, input.Data, plain.Length);
            // CRYPTPROTECT_UI_FORBIDDEN | CRYPTPROTECT_LOCAL_MACHINE
            if (!CryptProtectData(ref input, name, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0x5, out output))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            byte[] result = new byte[output.Size];
            Marshal.Copy(output.Data, result, 0, output.Size);
            return result;
        } finally {
            Marshal.FreeHGlobal(input.Data);
            if (output.Data != IntPtr.Zero) LocalFree(output.Data);
        }
    }
}
'@
    [Console]::Out.Write([Convert]::ToBase64String([VpnukTunnelDpapi]::Protect($plain, $TunnelName)))
} catch {
    [Console]::Error.WriteLine('Could not protect the AmneziaWG configuration.')
    exit 1
}
