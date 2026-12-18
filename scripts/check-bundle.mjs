import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const distDir = join(process.cwd(), 'dist');

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const files = walk(distDir);
const failures = [];

for (const file of files) {
  if (file.endsWith('.map')) {
    failures.push(`Source map found in dist/: ${file}`);
    continue;
  }
  const ext = extname(file).toLowerCase();
  if (ext !== '.js' && ext !== '.mjs' && ext !== '.html') continue;
  const content = readFileSync(file, 'utf8');

  if (/\bnode:[a-z0-9_-]+/i.test(content)) {
    failures.push(`node:* reference found in ${file}`);
  }
  if (/\bBuffer\.from\b|\bBuffer\.alloc\b|\bBuffer\.isBuffer\b/.test(content)) {
    failures.push(`Node Buffer reference found in ${file}`);
  }
  if (/\bprocess\.env\b|\bprocess\.versions\b|\bprocess\.nextTick\b/.test(content)) {
    failures.push(`Node process reference found in ${file}`);
  }
  if (/sourceMappingURL=/i.test(content)) {
    failures.push(`sourceMappingURL comment found in ${file}`);
  }
  if (ext === '.html' && /<style\b|\bonclick=|\boninput=|\bonkeydown=/i.test(content)) {
    failures.push(`Inline style or handler found in ${file}`);
  }
}

if (failures.length > 0) {
  console.error('Bundle boundary check FAILED:');
  for (const f of failures) console.error(' -', f);
  process.exit(1);
}

const jsFiles = files.filter((f) => f.endsWith('.js'));
const totalJsKb = jsFiles.reduce((acc, f) => acc + statSync(f).size, 0) / 1024;
console.log(
  `Bundle boundary check PASSED (${files.length} files, ${jsFiles.length} JS bundles, ${totalJsKb.toFixed(1)} KiB JS, 0 node:*, 0 Buffer/process, 0 sourcemaps).`,
);
