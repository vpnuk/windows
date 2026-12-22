$ErrorActionPreference = 'Stop'
try {
    Add-Type -AssemblyName System.Security
    $encoded = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($encoded)) { throw 'Missing input.' }
    $plain = [Convert]::FromBase64String($encoded)
    if ($plain.Length -gt 65536) { throw 'Configuration is too large.' }
    $protected = [Security.Cryptography.ProtectedData]::Protect(
        $plain,
        $null,
        [Security.Cryptography.DataProtectionScope]::LocalMachine
    )
    [Console]::Out.Write([Convert]::ToBase64String($protected))
} catch {
    [Console]::Error.WriteLine('Could not protect the AmneziaWG configuration.')
    exit 1
}
