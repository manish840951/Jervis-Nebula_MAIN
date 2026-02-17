import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import fetch from 'node-fetch';
import { pipeline } from '@xenova/transformers';
import path from 'path';
import os from 'os';
import { exec } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import fsPromises from 'fs/promises';

const app = express();
app.use(cors());
app.use(bodyParser.json());

const QDRANT_URL = 'http://localhost:6333';
const COLLECTION_NAME = 'Chat_history';
const DEFAULT_TOP_K = 15;

let embedder;
let pathResolutionPromise = null;
// ✅ Fix: Correctly resolve Desktop/Documents/Downloads
async function resolveSpecialPath(inputPath) {
    const normalized = inputPath.trim().toLowerCase();
    
    // Determine path type based on prefix
    let pathType = null;
    if (normalized.startsWith('desk')) pathType = 'desktop';
    else if (normalized.startsWith('doc')) pathType = 'documents';
    else if (normalized.startsWith('down')) pathType = 'downloads';
    
    // Return original path if not a special type
    if (!pathType) return inputPath;

    if (!pathResolutionPromise) {
        pathResolutionPromise = (async () => {
            try {
                const home = os.homedir();
                const oneDriveBase = path.join(home, 'OneDrive');
                
                const [desktop, documents] = await Promise.all([
                    resolvePathWithFallback(
                        path.join(oneDriveBase, 'Desktop'),
                        path.join(home, 'Desktop')
                    ),
                    resolvePathWithFallback(
                        path.join(oneDriveBase, 'Documents'),
                        path.join(home, 'Documents')
                    )
                ]);
                const downloads = path.join(home, 'Downloads');
                
                return { desktop, documents, downloads };
            } catch (error) {
                pathResolutionPromise = null;
                throw error;
            }
        })();
    }

    const paths = await pathResolutionPromise;
    return paths[pathType];
}

// Helper function for OneDrive fallback resolution
async function resolvePathWithFallback(primaryPath, fallbackPath) {
    try {
        await fsPromises.access(primaryPath);
        return primaryPath;
    } catch {
        return fallbackPath;
    }
}


async function ensureQdrantCollection() {
  try {
    const listResponse = await fetch(`${QDRANT_URL}/collections`);
    if (!listResponse.ok) throw new Error('Failed to list collections');
    const { result } = await listResponse.json();
    const exists = result.collections.some(c => c.name === COLLECTION_NAME);
    if (!exists) {
      console.log('🏗️ Creating new collection...');
      const createResponse = await fetch(
        `${QDRANT_URL}/collections/${COLLECTION_NAME}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            vectors: { size: 384, distance: 'Cosine', on_disk: true }
          })
        }
      );
      if (!createResponse.ok)
        throw new Error(`Collection creation failed: ${await createResponse.text()}`);

      const indexResponse = await fetch(
        `${QDRANT_URL}/collections/${COLLECTION_NAME}/index`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            field_name: 'timestamp',
            field_schema: {
              type: 'integer',
              index: {
                type: 'range',
                options: { range: { max: 9223372036854775807, min: 0 } }
              }
            }
          })
        }
      );
      if (!indexResponse.ok)
        throw new Error(`Timestamp index creation failed: ${await indexResponse.text()}`);
      console.log('📚 Collection created with timestamp range index');
    } else {
      console.log('✅ Collection already exists');
    }
  } catch (err) {
    console.error('🚨 Collection initialization error:', err);
    throw err;
  }
}

async function getEmbedding(text) {
  const output = await embedder(text, { pooling: 'mean', normalize: true });
  return Array.from(output.data);
}

// Store embedding
app.post('/store', async (req, res) => {
  try {
    const { sender, text, id } = req.body;
    const vector = await getEmbedding(text);
    const timestamp = Date.now();
    const qdrantResponse = await fetch(
      `${QDRANT_URL}/collections/${COLLECTION_NAME}/points?wait=true`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          points: [
            {
              id: id || uuidv4(),
              vector,
              payload: { sender, text, timestamp }
            }
          ]
        })
      }
    );
    if (!qdrantResponse.ok)
      throw new Error(`Qdrant storage error: ${await qdrantResponse.text()}`);
    res.json({ success: true });
  } catch (err) {
    console.error('📥 Storage error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Retrieve similar text
app.post('/retrieve', async (req, res) => {
  try {
    const { query, topK = DEFAULT_TOP_K } = req.body;
    if (!query) return res.status(400).json({ error: 'Query is required' });
    const vector = await getEmbedding(query);
    const response = await fetch(
      `${QDRANT_URL}/collections/${COLLECTION_NAME}/points/search`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vector, limit: topK, with_payload: true })
      }
    );
    if (!response.ok) throw new Error(`Search failed: ${await response.text()}`);
    const { result } = await response.json();
    const sorted = result.sort((a, b) => a.payload.timestamp - b.payload.timestamp);
    res.json(sorted.map(p => ({ sender: p.payload.sender, text: p.payload.text })));
  } catch (err) {
    console.error('🔍 Retrieval error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ✅ Fixed: Create folder
app.post('/create-folder', async (req, res) => {
  const { name, dirPath } = req.body;
  try {
    const resolved = await resolveSpecialPath(dirPath);
    const fullPath = path.join(resolved, name);
    await fsPromises.mkdir(fullPath, { recursive: true });
    console.log('📁 Folder created at:', fullPath);
    res.json({ success: true, path: fullPath });
  } catch (error) {
    console.error('❌ Folder creation error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Open folder
app.post('/open-folder', async (req, res) => {
  try {
    const resolvedPath = await resolveSpecialPath(req.body.path);
    let command;
    if (process.platform === 'win32') {
      command = `explorer "${resolvedPath}"`;
    } else if (process.platform === 'darwin') {
      command = `open "${resolvedPath}"`;
    } else {
      command = `xdg-open "${resolvedPath}"`;
    }

    exec(command, (error) => {
      if (error) return res.status(500).json({ success: false, error: error.message });
      res.json({ success: true });
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Shutdown system
app.post('/shutdown', (req, res) => {
  const command = process.platform === 'win32' ? 'shutdown /s /t 0' : 'shutdown now';
  exec(command, (error) => {
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true });
  });
});

// Start server
(async () => {
  try {
    console.log('⏳ Loading embedding model...');
    embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    console.log('✅ Embedder ready');
    await ensureQdrantCollection();
    const PORT = 8000;
    app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
  } catch (err) {
    console.error('🚨 Initialization failed:', err);
    process.exit(1);
  }
})();
