<?php
 function bzc_tag_type(array $body, int $i, string $tag): array {
   $out = [];
   $s = substr(ltrim($body[$i]), strlen($tag) + 1);
   $cur = "@" . $tag;
   if (preg_match('/^[ \t]+/', $s, $m) !== 1) { return [[$cur], $i + 1]; }
   $cur .= " ";
   $s = substr($s, strlen($m[0]));
   $depth = 0;
   $q = null;
   while (true) {
     $len = strlen($s);
     $k = 0;
     for (; $k < $len; $k++) {
       $ch = $s[$k];
       if ($q !== null) { if ($ch === $q) { $q = null; } continue; }
       if ($ch === "'" || $ch === '"') { $q = $ch; continue; }
       if (strpos("<{([", $ch) !== false) { $depth++; continue; }
       if (strpos(">})]", $ch) !== false) {
         if (!($ch === ">" && $k > 0 && ($s[$k - 1] === "-" || $s[$k - 1] === "="))) { $depth = max(0, $depth - 1); }
         continue;
       }
       if (($ch === " " || $ch === "\t") && $depth === 0) {
         if ($k > 0 && $s[$k - 1] === ":") { continue; }
         break;
       }
     }
     $cur .= substr($s, 0, $k);
     if ($k < $len || $depth === 0) { $rem = substr($s, $k); break; }
     $out[] = rtrim($cur);
     $i++;
     if ($i >= count($body)) { return [$out, $i]; }
     $s = $body[$i];
     $cur = "";
   }
   $name = $tag === "param"
     ? '/^[ \t]+((?:\.\.\.)?&?\$\w+|\[?(?:\.\.\.)?[A-Za-z_$][\w$.]*(?:=[^\]\s]*)?\]?)/'
     : '/^[ \t]+((?:\.\.\.)?&?\$\w+)/';
   if (($tag === "param" || $tag === "var") && preg_match($name, $rem, $m) === 1) {
     $cur .= " " . $m[1];
   }
   $out[] = rtrim($cur);
   return [$out, $i + 1];
 }

 // A regular docblock ships nothing (@param/@return/@var and @plathix-* are analyzer-only,
 // dropped from the ZIP — issue #1687). A WP-CLI command docblock (owner decision: "ships
 // whole") is the one exception, but it still loses its own @param/@return/@var/@plathix-*
 // lines — WP-CLI's own DocParser::get_longdesc() stops at the first line starting with
 // `@` (confirmed by reading DocParser.php, lines 70-73, of the WP-CLI source), so a
 // trailing @param line in a command's docblock is dead prose there too, same reason as
 // everywhere else; only the WP-CLI-specific shape (@subcommand, ## OPTIONS, ## EXAMPLES,
 // the short/long description) is preserved verbatim, because WP-CLI reads it at
 // runtime/`--help` time (WP_CLI\Dispatcher\CommandFactory::create_subcommand() reads
 // @subcommand, falling back to the method name).
 function bzc_doc(string $raw, bool $isWpCliDoc): ?string {
   if ($isWpCliDoc) {
     $lines = explode("\n", $raw);
     $n = count($lines);
     $kept = []; $keptFlat = [];
     $drop = false;
     foreach ($lines as $i => $l) {
       $body = $l;
       if ($i === 0) { $body = preg_replace('~^\s*/\*\*~', '', $body); }
       if ($i === $n - 1) { $body = preg_replace('~\*/\s*$~', '', $body); }
       if ($i > 0) { $body = preg_replace('~^[ \t]*\*(?!/) ?~', '', $body); }
       $flat = ltrim($body);
       if (preg_match('/^@(param|return|var|plathix-[\w-]+)\b/', $flat) === 1) { $drop = true; continue; }
       // A continuation line of a multi-line @param (deeper indent than the tag, no new `@`)
       // is dropped too; a line starting a NEW tag (any `@word`) or back at the base indent
       // of ordinary prose ends the drop.
       if ($drop) {
         if ($flat === "" || preg_match('/^@/', $flat) === 1) { $drop = false; }
         else { continue; }
       }
       $kept[$i] = $l;
       $keptFlat[$i] = $flat;
     }
     // Trailing blank lines are the seam the tag block left behind (the line that ended the
     // drop by being blank, not meaningful prose) — do not keep them at the end of the doc.
     $keptKeys = array_keys($kept);
     while ($keptKeys !== [] && trim($keptFlat[end($keptKeys)]) === "") {
       unset($kept[array_pop($keptKeys)]);
     }
     if ($kept === []) { return null; }
     $idxs = array_keys($kept);
     $first = $idxs[0]; $last = $idxs[count($idxs) - 1];
     $out = $kept;
     if ($first !== 0) { preg_match('/^[ \t]*/', $lines[0], $ws); $out = [$ws[0] . "/**"] + $out; }
     // $lines[$n-1] is the original closing line verbatim (e.g. "\t */") — reused as-is
     // rather than reconstructed, so its exact original formatting survives untouched.
     if ($last !== $n - 1) { $out[] = $lines[$n - 1]; }
     return implode("\n", $out);
   }
   // @param/@return/@var and @plathix-* are read only by static analyzers, never at
   // runtime or by a release-ZIP consumer — the release ZIP drops them (issue #1687).
   return null;
 }

 function bzc_keep(string $raw, bool $isWpCliDoc = false): ?string {
   $nl = "";
   if (substr($raw, -1) === "\n") { $nl = "\n"; $raw = substr($raw, 0, -1); }
   if (strncmp($raw, "<!--", 4) === 0) { return null; }
   if (preg_match('/^[\s*\/]*Plugin Name:/m', $raw) === 1) { return $raw . $nl; }
   if (preg_match('/@license\b/i', $raw) === 1) { return $raw . $nl; }
   $style = strncmp($raw, "//", 2) === 0 ? "//" : (($raw !== "" && $raw[0] === "#") ? "#" : "/*");
   if ($style === "//") { $body = substr($raw, 2); }
   elseif ($style === "#") { $body = substr($raw, 1); }
   else { $body = preg_replace('~^/\*+|\*+/$~', '', $raw); }
   $flat = trim(preg_replace('/^[ \t]*\*+ ?/m', '', $body));
   if (preg_match('/^translators:/i', $flat) === 1) { return $raw . $nl; }
   if (strpos($flat, "\n") === false && preg_match('/^(phpcs:(?:ignore|disable|enable)\b.*?)(?:\s+--(?:\s.*)?)?$/', $flat, $m) === 1) {
     $d = rtrim($m[1]);
     return ($style === "/*" ? "/* " . $d . " */" : $style . " " . $d) . $nl;
   }
   if (strncmp($raw, "/**", 3) === 0) {
     $doc = bzc_doc($raw, $isWpCliDoc);
     return $doc === null ? null : $doc . $nl;
   }
   return null;
 }

 // After a whole line is removed, the lines it sat between must not leave a blank-line seam
 // (two blank lines, a blank line before `}` or after `{`): the shipped code keeps its own style.
 function bzc_tidy(string $s, int $pos): string {
   if ($pos <= 0 || $pos > strlen($s)) { return $s; }
   $ps = strrpos(substr($s, 0, $pos - 1), "\n");
   $ps = $ps === false ? 0 : $ps + 1;
   $prev = substr($s, $ps, $pos - 1 - $ps);
   $ne = strpos($s, "\n", $pos);
   $next = $ne === false ? substr($s, $pos) : substr($s, $pos, $ne - $pos);
   $nextBlank = trim($next) === "" && $ne !== false;
   if (trim($prev) === "" && $nextBlank) { return substr($s, 0, $pos) . substr($s, $ne + 1); }
   if (trim($prev) === "" && $ps > 0 && strncmp(ltrim($next), "}", 1) === 0) { return substr($s, 0, $ps) . substr($s, $pos); }
   if (substr(rtrim($prev), -1) === "{" && $nextBlank) { return substr($s, 0, $pos) . substr($s, $ne + 1); }
   if ($nextBlank) {
     $ne2 = strpos($s, "\n", $ne + 1);
     $after = $ne2 === false ? substr($s, $ne + 1) : substr($s, $ne + 1, $ne2 - $ne - 1);
     if (strncmp(ltrim($after), "}", 1) === 0) { return substr($s, 0, $pos) . substr($s, $ne + 1); }
   }
   return $s;
 }

 function bzc_apply(string $source, array $spans): string {
   usort($spans, function ($a, $b) { return $a[0] <=> $b[0]; });
   for ($i = count($spans) - 1; $i >= 0; $i--) {
     [$start, $end] = $spans[$i];
     $raw = substr($source, $start, $end - $start);
     $keep = bzc_keep($raw, !empty($spans[$i][3]));
     // An inert docblock (shadowed by the next one) is dropped only when what it would keep is
     // tool-read type tags; the plugin header and licence blocks are not read through adjacency.
     if (!empty($spans[$i][2]) && $keep !== null
         && preg_match('/@license\b|^[\s*\/]*Plugin Name:/mi', $raw) !== 1) { $keep = null; }
     if ($keep === $raw) { continue; }
     if ($keep !== null) { $source = substr($source, 0, $start) . $keep . substr($source, $end); continue; }
     if (substr($raw, -1) === "\n") { $end--; }
     $ls = strrpos(substr($source, 0, $start), "\n");
     $ls = $ls === false ? 0 : $ls + 1;
     $le = strpos($source, "\n", $end);
     $le = $le === false ? strlen($source) : $le;
     $before = substr($source, $ls, $start - $ls);
     $after = substr($source, $end, $le - $end);
     if (trim($before) === "" && trim($after) === "") {
       $re = $le < strlen($source) ? $le + 1 : $le;
       $source = bzc_tidy(substr($source, 0, $ls) . substr($source, $re), $ls);
     } elseif (trim($after) === "") {
       $source = substr($source, 0, $ls) . rtrim($before) . substr($source, $le);
     } else {
       $left = $start > 0 ? $source[$start - 1] : " ";
       $right = $end < strlen($source) ? $source[$end] : " ";
       $glue = (preg_match('/[\w$]/', $left) === 1 && preg_match('/[\w$]/', $right) === 1) ? " " : "";
       // `a, /* note */ b` must not become `a,  b`: one of the two spaces goes with the comment.
       if ($left === " " && $right === " ") { $end++; }
       $source = substr($source, 0, $start) . $glue . substr($source, $end);
     }
   }
   return $source;
 }

 // Which (class, method) names are WP-CLI subcommand owners — read once from
 // _BZC_WP_CLI_OWNERS (JSON: {"ClassName": ["method", ...] | "*"}), computed by
 // build_zip_scan_wp_cli_doc_owners() over the whole tree before any file is cut.
 // "*" means the whole class was registered (WP_CLI::add_command('x', new ClassName())) —
 // every public method's docblock is a subcommand's own help text.
 function bzc_wp_cli_owners(): array {
   static $owners = null;
   if ($owners === null) {
     $raw = getenv("_BZC_WP_CLI_OWNERS");
     $owners = ($raw !== false && $raw !== "") ? (json_decode($raw, true) ?: []) : [];
   }
   return $owners;
 }

 function bzc_is_wp_cli_doc(?string $class, ?string $method): bool {
   if ($class === null || $method === null) { return false; }
   $owners = bzc_wp_cli_owners();
   if (!array_key_exists($class, $owners)) { return false; }
   $methods = $owners[$class];
   return $methods === "*" || (is_array($methods) && in_array($method, $methods, true));
 }

 function bzc_spans_php(string $s): array {
   $spans = [];
   $pos = 0;
   $lastDoc = null;
   $sig = [];
   $buffer = null;
   // Which docblock span index (in $spans) immediately precedes each `function` token's own
   // name token, and the (class, method) that name resolves to — collected in this one pass,
   // resolved into $spans[i][3] in a second, short pass below (a single-pass stateful resolve
   // tangled with the unrelated $lastDoc-reset-on-every-token rule below it and silently lost
   // the doc index before the method name was even seen; two passes read cleanly instead).
   $docBeforeFn = [];  // span index => [class-at-that-point, pending]
   $braceStack = [];
   $curClass = null;
   $pendingClass = false;
   $awaitingClassBrace = false;  // seen `class Name` (+ possible extends/implements), not yet its own `{`
   $pendingClassName = null;
   $pendingFn = false;
   $awaitingMethodFor = null;
   foreach (token_get_all($s) as $tok) {
     $text = is_array($tok) ? $tok[1] : $tok;
     $len = strlen($text);
     if (is_array($tok)) {
       // T_FINAL/T_ABSTRACT also prefix a class declaration (`final class X`), so they are
       // deliberately NOT in the modifier set below — only T_CLASS resets $pendingFn, to
       // cover the case where T_FINAL set it first and the class name would otherwise be
       // misread as a method name by the T_STRING branch further down.
       if ($tok[0] === T_CLASS) { $pendingClass = true; $pendingFn = false; $awaitingMethodFor = null; }
       elseif ($pendingClass && $tok[0] === T_STRING) { $pendingClass = false; $awaitingClassBrace = true; $pendingClassName = $tok[1]; }
       elseif (!$pendingFn && in_array($tok[0], [T_PUBLIC, T_PRIVATE, T_PROTECTED, T_STATIC, T_FUNCTION], true)) {
         // The first modifier/`function` keyword of a method declaration — capture $lastDoc
         // HERE, before the unrelated reset-on-every-non-whitespace-token rule below (which
         // exists for the "docblock followed by another docblock" check) clears it on this
         // very token.
         $pendingFn = true;
         $awaitingMethodFor = $lastDoc;
       } elseif ($pendingFn && $tok[0] === T_FUNCTION) {
         // no-op: already captured on the first modifier token above
       } elseif ($pendingFn && $tok[0] === T_STRING) {
         $pendingFn = false;
         if ($awaitingMethodFor !== null) { $docBeforeFn[$awaitingMethodFor] = [$curClass, $tok[1]]; }
         $awaitingMethodFor = null;
       }
     } elseif ($text === "{") {
       // A class pushes its OWN frame only at its own opening brace (reached after any
       // `extends X implements Y` in between) — every other `{` (method/function/control-flow
       // body) is an ordinary block frame. This is the only rule: no comparison against
       // $curClass, which only tells you the CURRENT class, not whether THIS brace is the
       // class's own.
       if ($awaitingClassBrace) {
         $awaitingClassBrace = false;
         $braceStack[] = ["class", $pendingClassName];
         $curClass = $pendingClassName;
       } else {
         $braceStack[] = ["block", null];
       }
     } elseif ($text === "}") {
       $frame = array_pop($braceStack);
       if ($frame !== null && $frame[0] === "class") {
         $curClass = null;
         foreach (array_reverse($braceStack) as $f) { if ($f[0] === "class") { $curClass = $f[1]; break; } }
       }
     }
     // An output buffer opened right before the close tag (`ob_start();` then the tag) holds what
     // follows until ob_get_clean(): JS when its first chunk is not markup, markup otherwise.
     if (is_array($tok) && $tok[0] === T_CLOSE_TAG && implode("", array_slice($sig, -4)) === "ob_start();") { $buffer = "open"; }
     if (is_array($tok) && $tok[0] === T_STRING && preg_match('/^ob_(get_clean|get_contents|end_clean|end_flush|get_flush)$/', $tok[1]) === 1) { $buffer = null; }
     if (!is_array($tok) || !in_array($tok[0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT, T_CLOSE_TAG, T_OPEN_TAG, T_INLINE_HTML], true)) {
       $sig[] = is_array($tok) ? $tok[1] : $tok;
       if (count($sig) > 8) { array_shift($sig); }
     }
     if (is_array($tok) && $tok[0] === T_DOC_COMMENT && $lastDoc !== null) {
       // A docblock followed by another docblock is inert: PHP tools read only the nearer one.
       // Dropping the nearer one's prose must not wake the inert one up, so it goes too.
       $spans[$lastDoc][2] = true;
     }
     if (!is_array($tok) || $tok[0] !== T_WHITESPACE) { $lastDoc = null; }
     if (is_array($tok) && ($tok[0] === T_COMMENT || $tok[0] === T_DOC_COMMENT)) {
       $spans[] = [$pos, $pos + $len];
       if ($tok[0] === T_DOC_COMMENT) { $lastDoc = count($spans) - 1; }
     } elseif (is_array($tok) && $tok[0] === T_INLINE_HTML) {
       if ($buffer === "open" && trim($text) !== "") { $buffer = ltrim($text)[0] === "<" ? "html" : "js"; }
       foreach (bzc_spans_inline_html($text, $buffer === "js") as [$a, $b]) { $spans[] = [$pos + $a, $pos + $b]; }
     }
     $pos += $len;
   }
   foreach ($docBeforeFn as $spanIdx => [$class, $method]) {
     $spans[$spanIdx][3] = bzc_is_wp_cli_doc($class, $method);
   }
   return $spans;
 }

 // Inline HTML inside a PHP file: HTML comments and the JS of script blocks. A bare JS chunk is
 // recognised by construction, not guessed: see bzc_spans_php (output buffer opened right before the
 // PHP close tag, first chunk not markup).
 function bzc_spans_inline_html(string $h, bool $js): array {
   if ($js) { return bzc_spans_js($h); }
   $spans = [];
   if (preg_match_all('/<!--(?!\[if|<!\[endif).*?-->/s', $h, $m, PREG_OFFSET_CAPTURE)) {
     foreach ($m[0] as $hit) { $spans[] = [$hit[1], $hit[1] + strlen($hit[0])]; }
   }
   if (preg_match_all('#<script\b[^>]*>(.*?)</script>#is', $h, $m, PREG_OFFSET_CAPTURE)) {
     foreach ($m[1] as $code) {
       foreach (bzc_spans_js($code[0]) as [$x, $y]) { $spans[] = [$code[1] + $x, $code[1] + $y]; }
     }
   }
   return $spans;
 }

 function bzc_spans_js(string $s): array {
   require_once getenv("_BZC_JS_AUTOLOAD");
   $tokens = null;
   foreach ([Peast\Peast::SOURCE_TYPE_MODULE, Peast\Peast::SOURCE_TYPE_SCRIPT] as $type) {
     try {
       $tokens = Peast\Peast::latest($s, ["comments" => true, "sourceType" => $type, "jsx" => true])->tokenize();
       break;
     } catch (\Throwable $e) {
       $err = $e->getMessage();
     }
   }
   if ($tokens === null) { fwrite(STDERR, "the JS lexer could not read this file: " . $err . "\n"); exit(1); }
   $spans = [];
   foreach ($tokens as $t) {
     if ($t->getType() === "Template") {
       // HTML comments written inside a template literal (markup templates) are comments of the
       // shipped markup. Each Template token is one chunk between `${...}` breaks: a comment that
       // opens in one chunk and closes in another cannot be cut safely, so it is a refusal.
       $v = $t->getValue();
       $base = strlen(mb_substr($s, 0, $t->getLocation()->getStart()->getIndex(), "UTF-8"));
       $off = 0;
       while (($o = strpos($v, "<!--", $off)) !== false) {
         $c = strpos($v, "-->", $o + 4);
         if ($c === false) { fwrite(STDERR, "an HTML comment in a template literal is split by \${...}\n"); exit(1); }
         $spans[] = [$base + $o, $base + $c + 3];
         $off = $c + 3;
       }
       if (strpos(substr($v, $off), "-->") !== false) { fwrite(STDERR, "an HTML comment in a template literal is split by \${...}\n"); exit(1); }
       continue;
     }
     if ($t->getType() !== "Comment") { continue; }
     // Peast positions count characters, not bytes.
     $a = strlen(mb_substr($s, 0, $t->getLocation()->getStart()->getIndex(), "UTF-8"));
     $b = strlen(mb_substr($s, 0, $t->getLocation()->getEnd()->getIndex(), "UTF-8"));
     $spans[] = [$a, $b];
   }
   return $spans;
 }

 function bzc_spans_css(string $s): array {
   $spans = [];
   $n = strlen($s);
   $i = 0;
   while ($i < $n) {
     $c = $s[$i];
     if ($c === '"' || $c === "'") {
       $i++;
       while ($i < $n && $s[$i] !== $c && $s[$i] !== "\n") { $i += $s[$i] === "\\" ? 2 : 1; }
       $i++;
       continue;
     }
     if ($c === "/" && $i + 1 < $n && $s[$i + 1] === "*") {
       $e = strpos($s, "*/", $i + 2);
       $e = $e === false ? $n : $e + 2;
       $spans[] = [$i, $e];
       $i = $e;
       continue;
     }
     if (($c === "u" || $c === "U") && strcasecmp(substr($s, $i, 4), "url(") === 0 && ($i === 0 || preg_match('/[\w-]/', $s[$i - 1]) !== 1)) {
       $j = $i + 4;
       while ($j < $n && ctype_space($s[$j])) { $j++; }
       if ($j < $n && $s[$j] !== '"' && $s[$j] !== "'") {
         $e = strpos($s, ")", $j);
         $i = $e === false ? $n : $e + 1;
         continue;
       }
       $i = $j;
       continue;
     }
     $i++;
   }
   return $spans;
 }

 // Shell and NEON: a `#` that starts a word outside quotes begins a comment to the end of the line
 // (the shebang excepted). Quote state carries across lines; shell heredoc bodies are data.
 function bzc_spans_hash(string $s, bool $shell): array {
   $spans = [];
   $n = strlen($s);
   $i = 0;
   $quote = "";
   $heredoc = null;
   $lineStart = 0;
   $pendingHeredoc = null;
   while ($i < $n) {
     if ($heredoc !== null) {
       $e = strpos($s, "\n", $i);
       $e = $e === false ? $n : $e;
       $line = substr($s, $i, $e - $i);
       if (($heredoc[1] ? ltrim($line, "\t") : $line) === $heredoc[0]) { $heredoc = null; }
       $i = $e + 1;
       $lineStart = $i;
       continue;
     }
     $c = $s[$i];
     if ($c === "\n") {
       if ($pendingHeredoc !== null && $quote === "") { $heredoc = $pendingHeredoc; $pendingHeredoc = null; }
       $i++;
       $lineStart = $i;
       continue;
     }
     if ($quote === "'") { if ($c === "'") { $quote = ""; } $i++; continue; }
     if ($c === "\\") { $i += 2; continue; }
     if ($quote === '"') { if ($c === '"') { $quote = ""; } $i++; continue; }
     if ($c === "'" && $shell) { $quote = "'"; $i++; continue; }
     if ($c === '"') { $quote = '"'; $i++; continue; }
     if ($c === "'" && !$shell) { $quote = "'"; $i++; continue; }
     if ($shell && $c === "<" && substr($s, $i, 2) === "<<" && substr($s, $i, 3) !== "<<<"
         && preg_match('/\G<<(-?)[ \t]*([\'"]?)([A-Za-z_][A-Za-z0-9_]*)\2/', $s, $h, 0, $i) === 1) {
       $pendingHeredoc = [$h[3], $h[1] === "-"];
       $i += strlen($h[0]);
       continue;
     }
     if ($c === "#") {
       $prev = $i > $lineStart ? $s[$i - 1] : "\n";
       $isShebang = $i === 0 && substr($s, 0, 2) === "#!";
       if (!$isShebang && ($prev === "\n" || $prev === " " || $prev === "\t" || ($shell && ($prev === ";" || $prev === "(" || $prev === "|" || $prev === "&")))) {
         $e = strpos($s, "\n", $i);
         $e = $e === false ? $n : $e;
         $spans[] = [$i, $e];
         $i = $e;
         continue;
       }
     }
     $i++;
   }
   return $spans;
 }

 // TypeScript (Peast reads JS only): `//` and `/* */` outside quotes and template literals,
 // including `${ ... }` nesting. A regex literal is not recognised — TypeScript sources here are
 // type declarations; a `/` that would open one is treated as an operator.
 function bzc_spans_ts(string $s): array {
   $spans = [];
   $n = strlen($s);
   $i = 0;
   $stack = [];
   while ($i < $n) {
     $c = $s[$i];
     $mode = end($stack);
     if ($mode === "`") {
       if ($c === "\\") { $i += 2; continue; }
       if ($c === "`") { array_pop($stack); $i++; continue; }
       if ($c === "$" && $i + 1 < $n && $s[$i + 1] === "{") { $stack[] = "{"; $i += 2; continue; }
       $i++;
       continue;
     }
     if ($c === '"' || $c === "'") {
       $i++;
       while ($i < $n && $s[$i] !== $c && $s[$i] !== "\n") { $i += $s[$i] === "\\" ? 2 : 1; }
       $i++;
       continue;
     }
     if ($c === "`") { $stack[] = "`"; $i++; continue; }
     if ($c === "{" && $mode === "{") { $stack[] = "{"; $i++; continue; }
     if ($c === "}" && $mode === "{") { array_pop($stack); $i++; continue; }
     if ($c === "/" && $i + 1 < $n && $s[$i + 1] === "/") {
       $e = strpos($s, "\n", $i);
       $e = $e === false ? $n : $e;
       $spans[] = [$i, $e];
       $i = $e;
       continue;
     }
     if ($c === "/" && $i + 1 < $n && $s[$i + 1] === "*") {
       $e = strpos($s, "*/", $i + 2);
       $e = $e === false ? $n : $e + 2;
       $spans[] = [$i, $e];
       $i = $e;
       continue;
     }
     $i++;
   }
   return $spans;
 }

 function bzc_spans_xml(string $s): array {
   $spans = [];
   if (preg_match_all('/<!--.*?-->/s', $s, $m, PREG_OFFSET_CAPTURE)) {
     foreach ($m[0] as $hit) { $spans[] = [$hit[1], $hit[1] + strlen($hit[0])]; }
   }
   return $spans;
 }

 $kind = getenv("_BZC_KIND");
 $source = stream_get_contents(STDIN);
 switch ($kind) {
   case "php": $spans = bzc_spans_php($source); break;
   case "js": $spans = bzc_spans_js($source); break;
   case "ts": $spans = bzc_spans_ts($source); break;
   case "css": $spans = bzc_spans_css($source); break;
   case "sh": $spans = bzc_spans_hash($source, true); break;
   case "neon": $spans = bzc_spans_hash($source, false); break;
   case "xml": $spans = bzc_spans_xml($source); break;
   default: fwrite(STDERR, "unknown comment kind\n"); exit(2);
 }
 $out = bzc_apply($source, $spans);
 if ($kind === "php" && $spans !== []) {
   // A PHP block that held only comments is now an empty open/close tag pair on its own line:
   // it printed nothing and goes with its line (its indentation would be the only trace left).
   $out = preg_replace('/^[ \t]*<\?php\s*\?>[ \t]*\n/m', '', $out);
 }
 echo $out;
