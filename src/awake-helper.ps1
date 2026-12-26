$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class LoyalAwakeNative {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SetThreadExecutionState(uint esFlags);
    private const uint ES_CONTINUOUS = 0x80000000;
    private const uint ES_SYSTEM_REQUIRED = 0x00000001;
    private const uint ES_DISPLAY_REQUIRED = 0x00000002;

    public static uint Acquire() {
        return SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
    }

    public static uint Release() {
        return SetThreadExecutionState(ES_CONTINUOUS);
    }
}
"@

if ([LoyalAwakeNative]::Acquire() -eq 0) {
    [Console]::Error.WriteLine('SetThreadExecutionState failed with Win32 error ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
    exit 1
}

[Console]::Out.WriteLine('LOYAL_AWAKE_READY')
[Console]::Out.Flush()

try {
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line -or $line -eq 'STOP') { break }
    }
} finally {
    [void][LoyalAwakeNative]::Release()
}
