$node = $env:NODE
if (-not $node) { $node = "node" }
& $node (Join-Path $PSScriptRoot "main.js") ssh-port-forward $args