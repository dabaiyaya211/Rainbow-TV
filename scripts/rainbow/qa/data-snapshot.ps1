# Writes a name/size/time listing of the RainbowTV and official OpenTV data folders (never file contents) so two snapshots can be diffed (RAI-14).
# Usage: powershell -File data-snapshot.ps1 -Out C:\work\snap1.tsv
param([string]$Out)
$roots = @{ 'rainbow-appdata'="$env:APPDATA\RainbowTV"; 'rainbow-home'="$env:USERPROFILE\.rainbowtv"; 'official-appdata'="$env:APPDATA\OpenTV"; 'official-home'="$env:USERPROFILE\.opentv"; 'official-app'="$env:LOCALAPPDATA\Programs\OpenTV"; 'rainbow-app'="$env:LOCALAPPDATA\Programs\RainbowTV" }
$lines = foreach($k in $roots.Keys | sort){ $r=$roots[$k]; if(-not (Test-Path $r)){ "$k`tABSENT"; continue }
  $items = Get-ChildItem -LiteralPath $r -Recurse -Force -ErrorAction SilentlyContinue
  "$k`tEXISTS`tentries=$($items.Count)`tbytes=$((($items | ?{ -not $_.PSIsContainer } | measure Length -Sum).Sum))`tnewest=$(($items | sort LastWriteTimeUtc -Descending | select -First 1).LastWriteTimeUtc.ToString('o'))"
  if($k -like '*app'){ continue }
  foreach($i in $items){ "$k`t$($i.FullName.Substring($r.Length))`t$(if($i.PSIsContainer){'D'}else{'F'})`t$($i.Length)`t$($i.LastWriteTimeUtc.Ticks)" } }
$lines | Set-Content -Encoding UTF8 $Out
($lines | ?{ $_ -match "`tEXISTS|`tABSENT" }) -join "`n"
