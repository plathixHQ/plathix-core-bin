<?php
    $root = $argv[1];
    $owners = [];
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS));
    $callPattern = "/\\\\?WP_CLI::add_command\\(\\s*(?:\x27|\")[^\x27\"]*(?:\x27|\")\\s*,\\s*(.+?)\\s*\\)\\s*;/s";
    foreach ($it as $f) {
      if (!$f->isFile() || $f->getExtension() !== "php") { continue; }
      if (strpos($f->getPathname(), "/vendor/") !== false || strpos($f->getPathname(), "/node_modules/") !== false) { continue; }
      $src = file_get_contents($f->getPathname());
      if (strpos($src, "add_command") === false) { continue; }
      if (preg_match_all($callPattern, $src, $calls, PREG_SET_ORDER) < 1) { continue; }
      foreach ($calls as $call) {
        $owner = trim($call[1]);
        $className = null; $method = null;
        if (preg_match("/^new\\s+([A-Za-z_][\\w]*)\\s*\\(/", $owner, $m) === 1) { $className = $m[1]; $method = "*"; }
        elseif (preg_match("/^\\[\\s*new\\s+([A-Za-z_][\\w]*)\\s*\\(.*?,\\s*(?:\x27|\")([A-Za-z_][\\w]*)(?:\x27|\")\\s*\\]$/s", $owner, $m) === 1) { $className = $m[1]; $method = $m[2]; }
        elseif (preg_match("/^\\$(\\w+)$/", $owner, $m) === 1) {
          // Same-file resolve only: `$var = new ClassName(` anywhere earlier in this file.
          if (preg_match("/\\\$" . preg_quote($m[1], "/") . "\\s*=\\s*new\\s+([A-Za-z_][\\w]*)\\s*\\(/", $src, $vm) === 1) { $className = $vm[1]; $method = "*"; }
        }
        if ($className === null) { continue; }
        if (!isset($owners[$className])) { $owners[$className] = $method === "*" ? "*" : [$method]; continue; }
        if ($owners[$className] === "*" || $method === "*") { $owners[$className] = "*"; continue; }
        $owners[$className] = array_values(array_unique(array_merge((array) $owners[$className], [$method])));
      }
    }
    echo json_encode($owners);
