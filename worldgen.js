// World generation using Simplex noise and a deterministic seed
const SimplexNoise = require('simplex-noise');

class WorldGenerator {
  constructor(seed = 12345) {
    this.seed = seed;
    // Create simplex noise generators (seeded)
    const prng = this.seededRandom(seed);
    this.simplex = new SimplexNoise(prng);
  }

  /**
   * Seeded random number generator for deterministic noise
   */
  seededRandom(seed) {
    return function() {
      seed = (seed * 9301 + 49297) % 233280;
      return seed / 233280;
    };
  }

  /**
   * Get terrain height at coordinates
   */
  getTerrainHeight(x, z) {
    // Get height at surface using 2D simplex noise
    const heightNoise = this.simplex.noise2D(x * 0.02, z * 0.02);
    const baseHeight = 64 + heightNoise * 16; // Range: 48-80
    
    // Add finer terrain detail with secondary noise
    const detailNoise = this.simplex.noise2D(x * 0.05, z * 0.05);
    const terrainHeight = baseHeight + detailNoise * 8;
    
    return Math.floor(terrainHeight);
  }

  /**
   * Get block type at specific coordinates
   * Base terrain generation without modifications
   */
  getBlockType(x, y, z) {
    // Water level at y=62
    const waterLevel = 62;
    
    // Get cached terrain height
    const terrainHeight = this.getTerrainHeight(x, z);
    
    // Underground cave system using 3D noise (less frequent)
    if (y < terrainHeight - 5) {
      const caveNoise = this.simplex.noise3D(x * 0.1, y * 0.1, z * 0.1);
      if (caveNoise > 0.35) {
        return 0; // Air (caves)
      }
    }

    // Determine block type based on height
    if (y > terrainHeight) {
      return 0; // Air
    } else if (y > terrainHeight - 1) {
      return 2; // Grass
    } else if (y > terrainHeight - 4) {
      return 3; // Dirt
    } else if (y > waterLevel) {
      return 1; // Stone
    } else if (y >= waterLevel - 5) {
      return 9; // Water
    } else {
      return 1; // Stone (deep underground)
    }
  }

  /**
   * Generate a full chunk (16x16xH)
   * Returns array of block types
   */
  generateChunk(chunkX, chunkZ) {
    const blocks = [];
    const worldX = chunkX * 16;
    const worldZ = chunkZ * 16;

    // Generate all blocks in chunk (256 height)
    for (let x = 0; x < 16; x++) {
      for (let z = 0; z < 16; z++) {
        for (let y = 0; y < 256; y++) {
          const blockType = this.getBlockType(
            worldX + x,
            y,
            worldZ + z
          );
          blocks.push(blockType);
        }
      }
    }

    return blocks;
  }

  /**
   * Get spawn point (top of terrain at 0,0)
   */
  getSpawnPoint() {
    const terrainHeight = this.getTerrainHeight(0, 0);
    return { x: 0.5, y: terrainHeight + 2, z: 0.5 };
  }
}

module.exports = WorldGenerator;
