const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Piscina = require('piscina');
const os = require('os');
const log = require('electron-log');

// Setup global logging and crash handling
log.transports.file.resolvePathFn = () => path.join(app.getPath('userData'), 'logs/main.log');
log.transports.file.maxSize = 5 * 1024 * 1024; // 5MB cap
console.log = log.log;
console.error = log.error;
console.warn = log.warn;

process.on('uncaughtException', (err) => {
  log.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  log.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Setup Piscina Pool globally to prevent CPU exhaustion on drop
const workerPool = new Piscina({
  filename: path.join(__dirname, 'worker.js'),
  maxThreads: os.cpus().length
});

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 700,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: false 
    }
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', async () => {
  if (workerPool) {
    await workerPool.destroy();
  }
});

ipcMain.on('renderer-error', (event, errorInfo) => {
  log.error('Renderer Error:', errorInfo);
});

ipcMain.handle('dialog:showOpenDialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'openDirectory'],
    message: 'Select a single image file or a flat directory of images'
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

const SUPPORTED_EXTS = ['.jpg', '.jpeg', '.png'];

function getTargetPath(inputPath, isDirectory) {
  const parsed = path.parse(inputPath);
  return path.join(parsed.dir, `${parsed.name}_optimized`);
}

function getUniqueTargetPath(baseTarget) {
  let counter = 2;
  let newTarget = `${baseTarget}_${counter}`;
  while (fs.existsSync(newTarget)) {
    counter++;
    newTarget = `${baseTarget}_${counter}`;
  }
  return newTarget;
}

// ---------------------------------------------
// CACHE LAYER MODULE
// ---------------------------------------------
const CACHE_FILE = path.join(app.getPath('userData'), 'optimization_cache.json');

function loadCache() {
  if (!fs.existsSync(CACHE_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  } catch (err) {
    return {};
  }
}

function saveCache(data) {
  const tempFile = `${CACHE_FILE}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(data), 'utf-8');
  fs.renameSync(tempFile, CACHE_FILE);
}

function calculateFileHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', data => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', err => reject(err));
  });
}

// ---------------------------------------------
// IPC: Process Item (Polymorphic Entry Point)
// ---------------------------------------------
ipcMain.on('process:item', async (event, { path: inputPath, config, action }) => {
  try {
    const stats = fs.statSync(inputPath);
    const isDirectory = stats.isDirectory();
    let targetPath = getTargetPath(inputPath, isDirectory);

    // Collision Resolution State Machine
    if (fs.existsSync(targetPath) && !action) {
      event.sender.send('collision-detected', { inputPath, targetPath, isFolder: isDirectory });
      return; 
    }

    if (action === 'overwrite') {
      fs.rmSync(targetPath, { recursive: true, force: true });
    } else if (action === 'duplicate') {
      targetPath = getUniqueTargetPath(targetPath);
    } 

    if (!fs.existsSync(targetPath)) {
      fs.mkdirSync(targetPath, { recursive: true });
    }

    // Gather valid files
    let rawFiles = [];
    if (isDirectory) {
      const items = fs.readdirSync(inputPath, { withFileTypes: true });
      rawFiles = items
        .filter(item => item.isFile() && SUPPORTED_EXTS.includes(path.extname(item.name).toLowerCase()))
        .map(item => path.join(inputPath, item.name));
    } else {
      if (SUPPORTED_EXTS.includes(path.extname(inputPath).toLowerCase())) {
        rawFiles.push(inputPath);
      }
    }

    const cacheDb = loadCache();
    const jobsQueue = [];
    const cacheHits = [];

    // Session Telemetry Tracker
    let sessionSourceBytes = 0;
    
    // Evaluate Cache State
    for (const file of rawFiles) {
      console.log(`[Main] Ingested file: ${file}`);
      const fileStats = fs.statSync(file);
      sessionSourceBytes += fileStats.size;

      console.log(`[Main] Calculating file hash for ${file}...`);
      const fileHash = await calculateFileHash(file);
      console.log(`[Main] Hash calculated: ${fileHash}`);
      const compositeKey = `${fileHash}_${config.formatPriority}_${config.quality}_${config.stripMetadata}`;
      
      const cachedEntry = cacheDb[compositeKey];
      
      let allAssetsExist = false;
      if (cachedEntry && cachedEntry.postCropWidth && cachedEntry.postCropHeight && cachedEntry.targetWidths) {
        // verify all physical files exist in targetPath
        allAssetsExist = cachedEntry.assets.every(assetFilename => {
          return fs.existsSync(path.join(targetPath, assetFilename));
        });
      }

      if (allAssetsExist) {
        cacheHits.push({ 
          inputPath: file, 
          compositeKey, 
          assets: cachedEntry.assets,
          postCropWidth: cachedEntry.postCropWidth,
          postCropHeight: cachedEntry.postCropHeight,
          targetWidths: cachedEntry.targetWidths
        });
      } else {
        jobsQueue.push({ file, compositeKey });
      }
    }

    console.log(`[Processor] ${rawFiles.length} Total | ${cacheHits.length} Cache Hits | ${jobsQueue.length} Pending Threads`);

    console.log(`[Main] Dispatching ${jobsQueue.length} jobs to global worker pool...`);
    const jobPromises = jobsQueue.map(job => {
      return workerPool.run({ inputPath: job.file, targetPath, config }).then(result => {
        return { compositeKey: job.compositeKey, ...result };
      });
    });

    const results = await Promise.all(jobPromises);
    console.log(`[Main] All worker pool jobs resolved.`);
    
    // Update Cache DB with new generated assets
    results.forEach(result => {
      const assetFilenames = result.generatedFiles.map(f => f.filename);
      cacheDb[result.compositeKey] = {
        assets: assetFilenames,
        postCropWidth: result.postCropWidth,
        postCropHeight: result.postCropHeight,
        targetWidths: result.targetWidths
      };
    });
    if (results.length > 0) saveCache(cacheDb);

    // Telemetry: Calculate total optimized physical bytes
    let sessionOptimizedBytes = 0;
    
    // Sum cached files
    cacheHits.forEach(hit => {
      hit.assets.forEach(assetFilename => {
        const outFilePath = path.join(targetPath, assetFilename);
        if (fs.existsSync(outFilePath)) {
          sessionOptimizedBytes += fs.statSync(outFilePath).size;
        }
      });
    });

    // Sum newly processed files
    results.forEach(res => {
      res.generatedFiles.forEach(fileObj => {
        if (fs.existsSync(fileObj.outPath)) {
          sessionOptimizedBytes += fs.statSync(fileObj.outPath).size;
        }
      });
    });

    const allProcessedItems = [];
    cacheHits.forEach(hit => {
      allProcessedItems.push({
        inputPath: hit.inputPath,
        postCropWidth: hit.postCropWidth,
        postCropHeight: hit.postCropHeight,
        targetWidths: hit.targetWidths
      });
    });
    results.forEach(res => {
      allProcessedItems.push({
        inputPath: res.inputPath,
        postCropWidth: res.postCropWidth,
        postCropHeight: res.postCropHeight,
        targetWidths: res.targetWidths
      });
    });

    const htmlSnippets = [];
    allProcessedItems.forEach(({ inputPath, postCropWidth, postCropHeight, targetWidths }) => {
      const parsed = path.parse(inputPath);
      const filename = parsed.name;
      const ext = parsed.ext.toLowerCase().replace('.', ''); // e.g. "jpg", "png", "jpeg"
      
      const maxW = targetWidths[targetWidths.length - 1];
      const maxH = Math.round(maxW / (postCropWidth / postCropHeight));
      
      const srcsetAvif = targetWidths.map(w => `${filename}_${w}.avif ${w}w`).join(', ');
      const srcsetWebp = targetWidths.map(w => `${filename}_${w}.webp ${w}w`).join(', ');
      
      let snippet = `<!-- ${parsed.base} -->\n<picture>\n`;
      
      if (config.formatPriority === 'avif') {
        snippet += `  <source srcset="${srcsetAvif}" type="image/avif">\n`;
        snippet += `  <source srcset="${srcsetWebp}" type="image/webp">\n`;
      } else {
        snippet += `  <source srcset="${srcsetWebp}" type="image/webp">\n`;
        snippet += `  <source srcset="${srcsetAvif}" type="image/avif">\n`;
      }
      
      snippet += `  <img src="${filename}_${maxW}.${ext}" alt="Optimized Asset" width="${maxW}" height="${maxH}" loading="lazy" fetchpriority="high">\n</picture>`;
      htmlSnippets.push(snippet);
    });

    console.log(`[Main] Sending process-finished IPC...`);
    event.sender.send('process-finished', { 
      targetPath, 
      processedCount: rawFiles.length,
      isBatch: isDirectory,
      htmlSnippets,
      telemetry: {
        sourceBytes: sessionSourceBytes,
        optimizedBytes: sessionOptimizedBytes
      }
    });
    
  } catch (err) {
    console.error('Processing error:', err);
  }
});
