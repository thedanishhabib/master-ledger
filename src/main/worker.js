const sharp = require('sharp');
const path = require('path');

// Enforce thread bounding invariant to prevent libvips from competing with worker_threads pool
sharp.concurrency(1);

const CANDIDATE_WIDTHS = [400, 800, 1200, 1600, 2000, 2560, 3200, 3840, 4800, 6000, 7680];

module.exports = async ({ inputPath, targetPath, config }) => {
  const parsed = path.parse(inputPath);
  const baseName = parsed.name;
  const legacyExt = parsed.ext.toLowerCase();

  // Dual-Codec Quality Slider Mapping Formula
  const webpQuality = config.quality;
  const avifQuantizer = Math.round(((100 - config.quality) / 100) * 63);

  console.log(`[Worker] Received file: ${inputPath}`);

  // Initialize pipeline
  let pipeline = sharp(inputPath);
  console.log(`[Worker] Starting metadata read...`);
  const metadata = await pipeline.metadata();
  console.log(`[Worker] Metadata read complete. Size: ${metadata.width}x${metadata.height}`);

  let rawWidth = metadata.width;
  let rawHeight = metadata.height;
  if (metadata.orientation >= 5) {
    rawWidth = metadata.height;
    rawHeight = metadata.width;
  }

  // Calculate the master even-rounded aspect ratio for the source image
  let postCropWidth = rawWidth;
  if (postCropWidth % 2 !== 0) postCropWidth -= 1;
  let postCropHeight = rawHeight;
  if (postCropHeight % 2 !== 0) postCropHeight -= 1;

  const lockedAspectRatio = postCropWidth / postCropHeight;

  // Step 1 & 2: Read EXIF Header and Execute Hard Transform (Rotate pixels)
  pipeline = pipeline.rotate();

  // Step 3: Purge Blocks
  // If stripMetadata is true, we simply omit .withMetadata(), which inherently strips EXIF
  if (!config.stripMetadata) {
    pipeline = pipeline.withMetadata();
  }

  const generatedFiles = [];

  // Generate 7-Asset Matrix
  const promises = [];

  // Helper to push slice generation
  const enqueueSlice = (reqWidth, format, options, suffix) => {
    let sliceWidth = Math.min(reqWidth, postCropWidth);
    if (sliceWidth % 2 !== 0) sliceWidth -= 1;
    let sliceHeight = Math.round(sliceWidth / lockedAspectRatio);
    if (sliceHeight % 2 !== 0) sliceHeight -= 1;

    const filename = `${baseName}_${reqWidth}${suffix}`;
    const outPath = path.join(targetPath, filename);
    generatedFiles.push({ filename, outPath, format });
    
    // Use explicit even dimensions and fit: 'cover' to crop perfectly
    promises.push(
      (async () => {
        console.log(`[Worker] Starting resize/transcode/write for ${filename}...`);
        await pipeline.clone()
          .resize({ width: sliceWidth, height: sliceHeight, fit: 'cover' })
          .toFormat(format, options)
          .toFile(outPath);
        console.log(`[Worker] Finished write for ${filename}.`);
      })()
    );
  };

  const targetWidths = [];
  for (let w of CANDIDATE_WIDTHS) {
    if (w < postCropWidth * 0.9) {
      targetWidths.push(w);
    }
  }
  targetWidths.push(postCropWidth);

  // Variable width slices
  targetWidths.forEach(width => {
    enqueueSlice(width, 'avif', { cqLevel: avifQuantizer, effort: 4 }, '.avif');
    enqueueSlice(width, 'webp', { quality: webpQuality, effort: 4 }, '.webp');
  });

  // 1 x Raw Native Legacy Fallback at max tier (postCropWidth)
  const nativeFormat = legacyExt === '.png' ? 'png' : 'jpeg';
  const nativeOptions = nativeFormat === 'png' ? { quality: webpQuality } : { quality: webpQuality };
  
  const legacyFilename = `${baseName}_${postCropWidth}${legacyExt}`;
  const legacyOutPath = path.join(targetPath, legacyFilename);
  generatedFiles.push({ filename: legacyFilename, outPath: legacyOutPath, format: nativeFormat });
  
  let legacyWidth = postCropWidth;
  let legacyHeight = postCropHeight;

  promises.push(
    (async () => {
      console.log(`[Worker] Starting resize/transcode/write for ${legacyFilename}...`);
      await pipeline.clone()
        .resize({ width: legacyWidth, height: legacyHeight, fit: 'cover' })
        [nativeFormat](nativeOptions) // e.g. .jpeg({ quality }) or .png({ quality })
        .toFile(legacyOutPath);
      console.log(`[Worker] Finished write for ${legacyFilename}.`);
    })()
  );

  console.log(`[Worker] Waiting for ${promises.length} Promise.all pipeline operations...`);
  // Execute all writes for this specific file concurrently within this worker thread
  await Promise.all(promises);
  console.log(`[Worker] Pipeline operations fully resolved for ${inputPath}`);

  return { 
    inputPath, 
    generatedFiles, 
    postCropWidth, 
    postCropHeight,
    targetWidths
  };
};
