# Records every TCP connection that belongs to the client or any of its child processes (sampled every 300 ms)
# plus every new DNS-cache entry on the machine while it runs. Catches connections that bypass the proxy
# (for example the packaged Node sidecar) - the proxy log alone would miss those.
#
#   powershell -File scripts\rainbow\qa\net-sample.ps1 -OutDir C:\work\qa\run        (stop: create <OutDir>\stop.flag)
param(
  [Parameter(Mandatory)][string]$OutDir,
  [string[]]$ProcessNames = @('RainbowTV.exe', 'OpenTV.exe'),
  [int]$RootPid = 0     # when given, only this process and its children are watched (other copies of the app are ignored)
)
$tcpOut = Join-Path $OutDir 'netstat-samples.tsv'
$dnsOut = Join-Path $OutDir 'dns-new-entries.tsv'
$stop = Join-Path $OutDir 'stop.flag'
Remove-Item $stop -ErrorAction SilentlyContinue
'time	process	pid	remote	state' | Out-File $tcpOut -Encoding utf8
'time	name	data' | Out-File $dnsOut -Encoding utf8
$seen = @{}
$dnsBefore = @{}
foreach ($d in (Get-DnsClientCache -ErrorAction SilentlyContinue)) { $dnsBefore["$($d.Entry)|$($d.Data)"] = 1 }
while (-not (Test-Path $stop)) {
  $procs = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name
  $tree = New-Object 'System.Collections.Generic.HashSet[int]'
  if ($RootPid -gt 0) { [void]$tree.Add($RootPid) }
  else { foreach ($r in @($procs | Where-Object { $ProcessNames -contains $_.Name })) { [void]$tree.Add([int]$r.ProcessId) } }
  do { $added = $false
    foreach ($p in $procs) { if ($tree.Contains([int]$p.ParentProcessId) -and $tree.Add([int]$p.ProcessId)) { $added = $true } }
  } while ($added)
  $names = @{}; foreach ($p in $procs) { $names[[int]$p.ProcessId] = $p.Name }
  foreach ($c in (Get-NetTCPConnection -ErrorAction SilentlyContinue)) {
    # Loopback peers are recorded too (a local proxy such as 127.0.0.1:7897 would otherwise hide real traffic);
    # net-report.mjs lists them separately and does not count them as external.
    if ($tree.Contains([int]$c.OwningProcess) -and $c.RemoteAddress -notin @('0.0.0.0', '::') -and $c.State -ne 'Listen') {
      $key = "$($c.OwningProcess)|$($c.RemoteAddress)|$($c.RemotePort)"
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = 1
        "$((Get-Date).ToString('o'))`t$($names[[int]$c.OwningProcess])`t$($c.OwningProcess)`t$($c.RemoteAddress):$($c.RemotePort)`t$($c.State)" | Out-File $tcpOut -Append -Encoding utf8
      }
    }
  }
  foreach ($d in (Get-DnsClientCache -ErrorAction SilentlyContinue)) {
    $k = "$($d.Entry)|$($d.Data)"
    if (-not $dnsBefore.ContainsKey($k)) { $dnsBefore[$k] = 1; "$((Get-Date).ToString('o'))`t$($d.Entry)`t$($d.Data)" | Out-File $dnsOut -Append -Encoding utf8 }
  }
  Start-Sleep -Milliseconds 300
}
