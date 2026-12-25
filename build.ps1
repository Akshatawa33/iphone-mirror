# Builds the Windows app with the C# compiler that ships with Windows. The engine (engine\*.js) needs no build.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ `
    /r:System.Management.dll "/out:$root\iPhone Mirror.exe" "$root\app\PhoneMirror.cs"
if ($LASTEXITCODE -ne 0) { throw 'App build failed.' }
Write-Host "Built: $root\iPhone Mirror.exe"
