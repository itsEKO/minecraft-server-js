// Database for storing only changed blocks (delta compression)
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

class WorldDatabase {
  constructor(dbPath = './world.db') {
    this.db = new sqlite3.Database(dbPath, (err) => {
      if (err) {
        console.error('Error opening database:', err);
      } else {
        console.log('Connected to world database');
      }
    });
    this.initializeDatabase();
  }

  /**
   * Initialize database schema
   */
  initializeDatabase() {
    this.db.serialize(() => {
      // Store world metadata (seed, version, etc)
      this.db.run(`
        CREATE TABLE IF NOT EXISTS world_metadata (
          id INTEGER PRIMARY KEY,
          seed INTEGER UNIQUE,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          last_modified DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Store only changed blocks (x, y, z, blockType)
      this.db.run(`
        CREATE TABLE IF NOT EXISTS block_changes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          x INTEGER,
          y INTEGER,
          z INTEGER,
          block_type INTEGER,
          changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(x, y, z)
        )
      `);

      // Create index for fast lookups
      this.db.run(`
        CREATE INDEX IF NOT EXISTS idx_block_coords 
        ON block_changes(x, y, z)
      `);
    });
  }

  /**
   * Initialize world with seed
   */
  initializeWorld(seed) {
    return new Promise((resolve, reject) => {
      this.db.run(
        'INSERT INTO world_metadata (seed) VALUES (?)',
        [seed],
        (err) => {
          if (err && err.code !== 'SQLITE_CONSTRAINT') {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });
  }

  /**
   * Get world seed
   */
  getWorldSeed() {
    return new Promise((resolve, reject) => {
      this.db.get(
        'SELECT seed FROM world_metadata LIMIT 1',
        (err, row) => {
          if (err) reject(err);
          else resolve(row ? row.seed : null);
        }
      );
    });
  }

  /**
   * Set a block as changed
   */
  setBlock(x, y, z, blockType) {
    return new Promise((resolve, reject) => {
      this.db.run(
        `INSERT INTO block_changes (x, y, z, block_type) 
         VALUES (?, ?, ?, ?)
         ON CONFLICT(x, y, z) 
         DO UPDATE SET block_type = excluded.block_type, changed_at = CURRENT_TIMESTAMP`,
        [x, y, z, blockType],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /**
   * Get a single block (returns null if not changed)
   */
  getBlock(x, y, z) {
    return new Promise((resolve, reject) => {
      this.db.get(
        'SELECT block_type FROM block_changes WHERE x = ? AND y = ? AND z = ?',
        [x, y, z],
        (err, row) => {
          if (err) reject(err);
          else resolve(row ? row.block_type : null);
        }
      );
    });
  }

  /**
   * Get all changed blocks in a region (useful for sync)
   */
  getChangedBlocksInRegion(minX, minY, minZ, maxX, maxY, maxZ) {
    return new Promise((resolve, reject) => {
      this.db.all(
        `SELECT x, y, z, block_type FROM block_changes 
         WHERE x >= ? AND x <= ? AND y >= ? AND y <= ? AND z >= ? AND z <= ?`,
        [minX, maxX, minY, maxY, minZ, maxZ],
        (err, rows) => {
          if (err) reject(err);
          else resolve(rows || []);
        }
      );
    });
  }

  /**
   * Get all changed blocks since a timestamp
   */
  getChangesSince(timestamp) {
    return new Promise((resolve, reject) => {
      this.db.all(
        `SELECT x, y, z, block_type FROM block_changes 
         WHERE changed_at > ?
         ORDER BY changed_at ASC`,
        [timestamp],
        (err, rows) => {
          if (err) reject(err);
          else resolve(rows || []);
        }
      );
    });
  }

  /**
   * Delete a block (set to air)
   */
  deleteBlock(x, y, z) {
    return this.setBlock(x, y, z, 0); // 0 = air
  }

  /**
   * Clear all block changes (reset world)
   */
  clearAllChanges() {
    return new Promise((resolve, reject) => {
      this.db.run('DELETE FROM block_changes', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * Get database statistics
   */
  getStats() {
    return new Promise((resolve, reject) => {
      this.db.get(
        'SELECT COUNT(*) as changed_blocks FROM block_changes',
        (err, row) => {
          if (err) reject(err);
          else resolve(row || { changed_blocks: 0 });
        }
      );
    });
  }

  /**
   * Close database connection
   */
  close() {
    return new Promise((resolve, reject) => {
      this.db.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

module.exports = WorldDatabase;
