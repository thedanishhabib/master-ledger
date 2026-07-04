import React, { useState, useEffect } from 'react';

function App() {
  const [formatPriority, setFormatPriority] = useState('avif');
  const [quality, setQuality] = useState(80);
  const [stripMetadata, setStripMetadata] = useState(true);
  
  const [isDragging, setIsDragging] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [collisionTarget, setCollisionTarget] = useState(null);
  const [telemetryData, setTelemetryData] = useState(null);
  const [codeSnippets, setCodeSnippets] = useState([]);
  
  // Listen for collision events from the main process
  useEffect(() => {
    // Setup global error forwarding
    const originalOnError = window.onerror;
    window.onerror = (message, source, lineno, colno, error) => {
      if (window.api && window.api.sendError) {
        window.api.sendError({ type: 'window.onerror', message, source, lineno, colno, stack: error?.stack });
      }
      if (originalOnError) return originalOnError(message, source, lineno, colno, error);
    };

    const handleUnhandledRejection = (event) => {
      if (window.api && window.api.sendError) {
        window.api.sendError({ type: 'unhandledrejection', reason: event.reason?.message || event.reason, stack: event.reason?.stack });
      }
    };
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    if (window.api) {
      const cleanup = window.api.onCollisionDetected((data) => {
        setIsProcessing(false);
        setCollisionTarget(data); // { inputPath, targetPath, isFolder }
      });
      
      const cleanupFinish = window.api.onProcessFinished((data) => {
        setIsProcessing(false);
        if (data.telemetry) {
          setTelemetryData(data.telemetry);
        }
        if (data.htmlSnippets) {
          if (data.isBatch) {
            setCodeSnippets(prev => [...prev, ...data.htmlSnippets]);
          } else {
            setCodeSnippets(data.htmlSnippets);
          }
        }
        console.log('Finished processing:', data);
      });

      // Auto-trigger test after 2 seconds
      setTimeout(() => {
        console.log('Auto-triggering test processing...');
        startProcessing('E:\\Image Optimizer v1\\test.jpg', 'overwrite');
      }, 2000);

      return () => {
        cleanup();
        cleanupFinish();
        window.removeEventListener('unhandledrejection', handleUnhandledRejection);
      };
    }
  }, []);

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      // In Electron, dropped files have an absolute `path` property
      const filePaths = Array.from(e.dataTransfer.files).map(f => f.path);
      if (filePaths.length > 0) {
        startProcessing(filePaths[0]); // Phase 1 assumes primary target
      }
    }
  };

  const startProcessing = (path, overrideAction = null) => {
    setIsProcessing(true);
    setCollisionTarget(null);
    setTelemetryData(null);
    // Don't clear codeSnippets here yet, let the backend response dictate append vs overwrite
    if (window.api) {
      window.api.processItem({
        path,
        config: { formatPriority, quality, stripMetadata },
        action: overrideAction // 'overwrite', 'merge', 'duplicate'
      });
    } else {
      console.warn("window.api not available - running in browser?");
      setTimeout(() => setIsProcessing(false), 1000);
    }
  };

  const handleManualPick = async () => {
    if (window.api) {
      const selectedPath = await window.api.showOpenDialog();
      if (selectedPath) {
        startProcessing(selectedPath);
      }
    }
  };

  const handleCollisionResolution = (action) => {
    if (collisionTarget) {
      startProcessing(collisionTarget.inputPath, action);
    }
  };

  const handleCopyAll = async () => {
    try {
      await navigator.clipboard.writeText(codeSnippets.join('\n\n'));
    } catch (err) {
      console.error("Failed to copy text: ", err);
    }
  };

  return (
    <div className="dashboard-container">
      <div className="header">
        <h1>Image Optimizer v1</h1>
        <p>Drop a single file or a flat folder to begin</p>
        {telemetryData && (
          <div className="telemetry-banner" style={{ marginTop: '1rem', padding: '0.75rem', background: 'rgba(16, 185, 129, 0.1)', border: '1px solid rgba(16, 185, 129, 0.2)', borderRadius: '8px', color: '#a7f3d0', fontSize: '0.875rem' }}>
            Session Optimization Impact: {(telemetryData.sourceBytes / 1024 / 1024).toFixed(2)} MB Source Total ──> {(telemetryData.optimizedBytes / 1024 / 1024).toFixed(2)} MB Optimized Total (Saved {(((telemetryData.sourceBytes - telemetryData.optimizedBytes) / telemetryData.sourceBytes) * 100).toFixed(1)}% Payload Space)
          </div>
        )}
      </div>

      {!isProcessing ? (
        <div 
          className={`dropzone ${isDragging ? 'active' : ''}`}
          onDragOver={handleDragOver}
          onDragEnter={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={handleManualPick}
        >
          <h3>Drag & Drop Assets Here</h3>
          <p>Or click to browse standard system dialog</p>
        </div>
      ) : (
        <div className="processing-state">
          <div className="spinner"></div>
          <h3>Processing Assets...</h3>
          <p>Analyzing and optimizing your images.</p>
        </div>
      )}

      {/* Code Output Desk Canvas */}
      {codeSnippets.length > 0 && (
        <div className="code-desk-container">
          <div className="code-desk-header">
            <span>Markup Output</span>
            <button onClick={handleCopyAll}>[Copy All]</button>
          </div>
          <pre className="code-desk-canvas">
            {codeSnippets.join('\n\n')}
          </pre>
        </div>
      )}

      <div className="controls-panel">
        {/* Control A: Format Priority Toggle */}
        <div className="control-group">
          <label>Format Priority</label>
          <div className="toggle-switch">
            <button 
              className={`toggle-option ${formatPriority === 'avif' ? 'active' : ''}`}
              onClick={() => setFormatPriority('avif')}
            >
              AVIF Primary
            </button>
            <button 
              className={`toggle-option ${formatPriority === 'webp' ? 'active' : ''}`}
              onClick={() => setFormatPriority('webp')}
            >
              WebP Primary
            </button>
          </div>
        </div>

        {/* Control B: Unified Quality Slider */}
        <div className="control-group">
          <div className="slider-header">
            <label>Compression Quality</label>
            <span style={{ fontSize: '0.875rem', fontWeight: 'bold' }}>{quality}</span>
          </div>
          <input 
            type="range" 
            className="range-slider" 
            min="0" 
            max="100" 
            value={quality}
            onChange={(e) => setQuality(Number(e.target.value))}
          />
        </div>

        {/* Control C: Metadata Scrubbing Toggle */}
        <div className="control-group">
          <label className="checkbox-group">
            <input 
              type="checkbox" 
              checked={stripMetadata} 
              onChange={(e) => setStripMetadata(e.target.checked)} 
            />
            Strip Metadata
          </label>
        </div>
      </div>

      {/* Collision Modal */}
      {collisionTarget && (
        <div className="modal-overlay">
          <div className="modal">
            <h2>Directory Collision Detected</h2>
            <p>
              The target destination <strong>{collisionTarget.targetPath}</strong> already exists on disk. 
              Execution has been halted to prevent unintended data loss.
              <br/><br/>
              How would you like to resolve this conflict?
            </p>
            <div className="modal-actions">
              <button className="btn danger" onClick={() => handleCollisionResolution('overwrite')}>
                Overwrite (Wipes Existing Directory)
              </button>
              <button className="btn primary" onClick={() => handleCollisionResolution('merge')}>
                Merge (Combines, Overwrites Matches)
              </button>
              <button className="btn" onClick={() => handleCollisionResolution('duplicate')}>
                Duplicate (Appends _2 suffix)
              </button>
              <button className="btn" onClick={() => setCollisionTarget(null)} style={{ marginTop: '0.5rem', background: 'transparent' }}>
                Cancel Process
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
