/* Import/copy product images into public/images/products and optionally update DB.

Why:
- Chat attachments aren't directly accessible as workspace files.
- This script lets you download images anywhere, then copy/rename them into the project
  with the correct names so the resolver can pick them up.

Usage examples (PowerShell):
  node scripts/import-product-images.js --src "C:\\Users\\you\\Downloads\\com-luc-bao.jpg" --dest "com-luc-bao"
  node scripts/import-product-images.js --src "C:\\Users\\you\\Downloads\\luc-tra-khoai-mon.jpg" --dest "luc-tra-khoai-mon" --update-db

Options:
  --src       Full path to the source image file
  --dest      Destination base name (no extension)
  --into      Destination folder under /public (default: images/products)
             Examples: images/story, images, uploads
  --update-db After copying, run replace-by-resolver to update imageUrl from fallback/placeholder
  --dry-run   Print what would happen without copying/updating
*/

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const out = { updateDb: false, dryRun: false, into: 'images/products' };
  for (let i = 2; i < (argv || []).length; i++) {
    const a = argv[i];
    if (a === '--update-db') out.updateDb = true;
    else if (a === '--dry-run' || a === '-n') out.dryRun = true;
    else if (a === '--src') out.src = argv[++i];
    else if (a === '--dest') out.dest = argv[++i];
    else if (a === '--into') out.into = argv[++i];
  }
  return out;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

async function runReplaceByResolver({ projectRoot }) {
  // Require inline to keep script usable without DB when not needed.
  const { execFileSync } = require('child_process');
  const scriptPath = path.join(projectRoot, 'scripts', 'replace-product-images-by-resolver.js');
  execFileSync(process.execPath, [scriptPath], { stdio: 'inherit', cwd: projectRoot });
}

async function main() {
  const args = parseArgs(process.argv);
  const projectRoot = path.join(__dirname, '..');
  const into = String(args.into || 'images/products').trim().replace(/^\\+|^\/+/, '').replace(/\\/g, '/');
  const destDir = path.join(projectRoot, 'public', ...into.split('/').filter(Boolean));

  const src = String(args.src || '').trim();
  const destBase = String(args.dest || '').trim();

  if (!src || !destBase) {
    // eslint-disable-next-line no-console
    console.error('Missing args. Required: --src "..." --dest "..."');
    process.exit(2);
  }

  if (!isFile(src)) {
    // eslint-disable-next-line no-console
    console.error(`Source file not found: ${src}`);
    process.exit(2);
  }

  const ext = path.extname(src).toLowerCase() || '.jpg';
  const destFile = `${destBase}${ext}`;
  const destAbs = path.join(destDir, destFile);

  if (args.dryRun) {
    // eslint-disable-next-line no-console
    console.log(`DRY-RUN: copy\n  from: ${src}\n  to:   ${destAbs}`);
    if (args.updateDb) {
      // eslint-disable-next-line no-console
      console.log('DRY-RUN: would run replace-product-images-by-resolver.js');
    }
    return;
  }

  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, destAbs);

  // eslint-disable-next-line no-console
  console.log(`Imported image: /${into}/${encodeURIComponent(destFile)}`);

  if (args.updateDb) {
    await runReplaceByResolver({ projectRoot });
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Import image failed:', err);
  process.exit(1);
});
