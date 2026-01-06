// Minecraft server with efficient world generation
const mc = require('minecraft-protocol');
const WorldGenerator = require('./worldgen');
const WorldDatabase = require('./worlddb');
const Chunk = require('prismarine-chunk')('1.8');
const Vec3 = require('vec3');

// Initialize world database and generator
const worldDb = new WorldDatabase('./world.db');
const WORLD_SEED = 42; // Fixed seed for deterministic terrain
let worldGen = new WorldGenerator(WORLD_SEED);

// Chunk cache to avoid regenerating the same chunks
const chunkCache = new Map();
const MAX_CHUNK_CACHE = 256; // Max cached chunks

// Player management
const players = new Map(); // entityId -> player data

let nextEntityId = 2; // Start at 2 (1 is the player themselves)

function getCacheKey(chunkX, chunkZ) {
  return `${chunkX},${chunkZ}`;
}

function cacheChunk(chunkX, chunkZ, chunkData) {
  const key = getCacheKey(chunkX, chunkZ);
  
  // Evict oldest if cache is full
  if (chunkCache.size >= MAX_CHUNK_CACHE) {
    const firstKey = chunkCache.keys().next().value;
    chunkCache.delete(firstKey);
  }
  
  chunkCache.set(key, {
    data: chunkData,
    timestamp: Date.now()
  });
}

function getCachedChunk(chunkX, chunkZ) {
  const key = getCacheKey(chunkX, chunkZ);
  return chunkCache.get(key);
}

// Initialize world on startup
(async () => {
  try {
    await worldDb.initializeWorld(WORLD_SEED);
    const stats = await worldDb.getStats();
    console.log(`World initialized. Seed: ${WORLD_SEED}, Changed blocks: ${stats.changed_blocks}`);
  } catch (err) {
    console.error('Failed to initialize world:', err);
  }
})();

const server = mc.createServer({
  'online-mode': false,
  port: 25565,
  host: '0.0.0.0',
  version: false
});

server.on('login', async (client) => {
  // Assign entity ID to this player
  const entityId = nextEntityId++;
  
  // Basic in-memory inventory for each player
  let inventory = Array(36).fill({present: false});

  // Handle cookie_request for modern clients
  client.on('cookie_request', () => {
    client.write('cookie_response', { cookies: [] });
  });

  // Log all incoming packet types
  const originalEmit = client.emit.bind(client);
  let packetCount = {};
  client.emit = function(event, ...args) {
    if (!event.startsWith('packet.') && event !== 'end' && event !== 'error' && event !== 'close' && event !== 'connect' && event !== 'listening') {
      packetCount[event] = (packetCount[event] || 0) + 1;
      if (packetCount[event] <= 5 || packetCount[event] % 10 === 0) {
        console.log(`[PACKET] ${event} (count: ${packetCount[event]})`);
      }
    }
    return originalEmit(event, ...args);
  };

  console.log(`${client.username} joined the server.`);

  // Player position
  const spawn = worldGen.getSpawnPoint();
  let px = spawn.x, py = spawn.y, pz = spawn.z;
  let yaw = 0, pitch = 0;

  // Send join game packet
  client.write('login', {
    entityId: entityId,
    gameMode: 0, // survival
    dimension: 0,
    difficulty: 1,
    maxPlayers: 20,
    levelType: 'default',
    reducedDebugInfo: false
  });

  // Send world seed to client (so it can generate matching terrain)
  client.write('custom_payload', {
    channel: 'world_seed',
    data: Buffer.from(JSON.stringify({ seed: WORLD_SEED }))
  });

  /**
   * Generate and send chunk with world gen + database modifications
   * Uses caching to avoid regenerating the same chunks
   */
  async function sendChunk(chunkX, chunkZ) {
    try {
      // Check cache first
      const cached = getCachedChunk(chunkX, chunkZ);
      if (cached) {
        console.log(`[CHUNK] Sending cached chunk ${chunkX},${chunkZ}`);
        client.write('map_chunk', cached.data);
        return;
      }

      console.log(`[CHUNK] Generating new chunk ${chunkX},${chunkZ}`);
      const chunk = new Chunk();
      const worldX = chunkX * 16;
      const worldZ = chunkZ * 16;

      // Fill chunk with generated terrain - optimized
      let blockCount = 0;
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          // Get height for this column
          let lastBlockY = 0;
          for (let y = 255; y >= 0; y--) {
            const blockType = worldGen.getBlockType(worldX + x, y, worldZ + z);
            if (blockType !== 0) {
              blockCount++;
            }
            // Set block - try both ways for compatibility
            try {
              chunk.setBlockType(new Vec3(x, y, z), blockType);
            } catch (e) {
              chunk.setBlockType(x, y, z, blockType);
            }
            if (blockType !== 0 && lastBlockY === 0) {
              lastBlockY = y;
            }
          }
        }
      }
      console.log(`[CHUNK] Built chunk ${chunkX},${chunkZ} with ${blockCount} non-air blocks`);

      // Apply stored block changes to chunk
      try {
        const changes = await worldDb.getChangedBlocksInRegion(worldX, 0, worldZ, worldX + 15, 255, worldZ + 15);
        if (changes && changes.length > 0) {
          console.log(`[CHUNK] Found ${changes.length} block changes in chunk ${chunkX},${chunkZ}`);
          changes.forEach(({ x, y, z, block_type }) => {
            const localX = x - worldX;
            const localZ = z - worldZ;
            try {
              chunk.setBlockType(new Vec3(localX, y, localZ), block_type);
            } catch (e) {
              chunk.setBlockType(localX, y, localZ, block_type);
            }
          });
        }
      } catch (err) {
        console.error(`Error loading block changes for chunk ${chunkX},${chunkZ}:`, err);
      }

      // Get the dumped chunk data
      const chunkData = chunk.dump();
      
      // Create packet
      const chunkPacket = {
        x: chunkX,
        z: chunkZ,
        groundUp: true,
        bitMap: chunk.getMask(),
        chunkData: chunkData,
        blockEntities: []
      };

      // Cache and send
      cacheChunk(chunkX, chunkZ, chunkPacket);
      console.log(`[CHUNK] Sending chunk ${chunkX},${chunkZ} to client (data size: ${chunkData.length})`);
      client.write('map_chunk', chunkPacket);
    } catch (err) {
      console.error(`Error in sendChunk(${chunkX}, ${chunkZ}):`, err);
    }
  }

  /**
   * Track which chunks have been sent to this client
   */
  const loadedChunks = new Set();

  /**
   * Load and send chunks around player's current position
   */
  async function updateChunksForPlayer(playerX, playerZ, waitForAll = false) {
    const viewDistance = 20; // Render distance - increased even more
    const centerChunkX = Math.floor(playerX / 16);
    const centerChunkZ = Math.floor(playerZ / 16);

    const chunksToLoad = [];
    
    // Calculate which chunks should be loaded
    for (let dx = -viewDistance; dx <= viewDistance; dx++) {
      for (let dz = -viewDistance; dz <= viewDistance; dz++) {
        const chunkX = centerChunkX + dx;
        const chunkZ = centerChunkZ + dz;
        const key = `${chunkX},${chunkZ}`;
        
        if (!loadedChunks.has(key)) {
          chunksToLoad.push({ chunkX, chunkZ, key });
          loadedChunks.add(key);
        }
      }
    }

    if (chunksToLoad.length > 0) {
      console.log(`[CHUNKS] Loading ${chunksToLoad.length} chunks around center (${centerChunkX}, ${centerChunkZ})`);
    }

    if (chunksToLoad.length === 0) return;

    // Load chunks in parallel for better performance
    const chunkPromises = chunksToLoad.map(({ chunkX, chunkZ }) =>
      sendChunk(chunkX, chunkZ).catch(err =>
        console.error(`Error sending chunk ${chunkX},${chunkZ}:`, err)
      )
    );

    if (waitForAll) {
      // Wait for all chunks (used at spawn)
      await Promise.all(chunkPromises);
    } else {
      // Fire-and-forget for movement updates (faster response)
      Promise.all(chunkPromises).catch(err => 
        console.error('Error loading chunks:', err)
      );
    }
  }

  /**
   * Send initial spawn chunks before setting player position
   */
  console.log(`[SPAWN] Loading initial spawn chunks for ${client.username}...`);
  await updateChunksForPlayer(px, pz, true);
  console.log(`[SPAWN] Initial spawn chunks loaded!`);

  /**
   * Continuously monitor and load chunks around the player
   * This ensures chunks are always available as the player moves
   */
  let lastChunkUpdatePos = { x: px, z: pz };
  let timerCheckCount = 0;
  const chunkUpdateInterval = setInterval(() => {
    timerCheckCount++;
    // Calculate distance moved since last update
    const dx = Math.abs(px - lastChunkUpdatePos.x);
    const dz = Math.abs(pz - lastChunkUpdatePos.z);
    
    // Update if player moved more than 1 block or check every 500ms anyway
    if (dx > 1 || dz > 1) {
      const centerChunkX = Math.floor(px / 16);
      const centerChunkZ = Math.floor(pz / 16);
      const lastChunkX = Math.floor(lastChunkUpdatePos.x / 16);
      const lastChunkZ = Math.floor(lastChunkUpdatePos.z / 16);
      console.log(`[CHUNKS-TIMER] Check #${timerCheckCount}: Player moved from chunk (${lastChunkX}, ${lastChunkZ}) to (${centerChunkX}, ${centerChunkZ}), loading chunks...`);
      lastChunkUpdatePos = { x: px, z: pz };
      updateChunksForPlayer(px, pz, false).catch(err =>
        console.error('Error in chunk update timer:', err)
      );
    }
  }, 500);

  /**
   * Send chunks as requested by client (fallback for explicit requests)
   */
  client.on('chunk_column_request', ({ x, z }) => {
    console.log(`Chunk request: ${x}, ${z}`);
    const key = `${x},${z}`;
    if (!loadedChunks.has(key)) {
      loadedChunks.add(key);
      sendChunk(x, z).catch(err =>
        console.error(`Error generating chunk ${x},${z}:`, err)
      );
    }
  });

  /**
   * Handle block breaking
   */
  client.on('block_dig', async ({ location, status }) => {
    if (status === 2) { // Finish digging
      const blockType = await worldDb.getBlock(location.x, location.y, location.z);
      const baseBlockType = worldGen.getBlockType(location.x, location.y, location.z);
      const actualType = blockType !== null ? blockType : baseBlockType;

      // Only allow breaking certain blocks
      if (actualType === 2 || actualType === 3 || actualType === 1) { // grass, dirt, stone
        // Update database
        await worldDb.setBlock(location.x, location.y, location.z, 0); // Air

        // Notify client of block change
        client.write('block_change', {
          location: location,
          type: 0
        });

        // Broadcast to other players would go here

        // Add to inventory
        let slot = inventory.findIndex(i => !i.present);
        if (slot !== -1) {
          inventory[slot] = { present: true, itemId: actualType, itemCount: 1 };
          client.write('set_slot', {
            windowId: 0,
            slot: slot,
            item: {
              present: true,
              itemId: Number(actualType),
              itemCount: 1,
              itemDamage: 0
            }
          });
        }
      }
    }
  });

  /**
   * Handle block placement
   */
  client.on('block_place', async (data) => {
    if (data.location) {
      const location = data.location;
      
      // Get item from inventory
      let itemSlot = null;
      for (let i = 0; i < inventory.length; i++) {
        if (inventory[i].present) {
          itemSlot = i;
          break;
        }
      }

      if (itemSlot !== null) {
        const itemId = inventory[itemSlot].itemId;
        
        // Place block in world
        await worldDb.setBlock(location.x, location.y, location.z, itemId);

        // Notify client
        client.write('block_change', {
          location: location,
          type: itemId
        });

        // Remove from inventory
        inventory[itemSlot].itemCount--;
        if (inventory[itemSlot].itemCount === 0) {
          inventory[itemSlot] = { present: false };
        }
        
        client.write('set_slot', {
          windowId: 0,
          slot: itemSlot,
          item: inventory[itemSlot]
        });
      }
    }
  });

  /**
   * Set player position and rotation
   */
  client.write('position', {
    x: px,
    y: py,
    z: pz,
    yaw: yaw,
    pitch: pitch,
    flags: 0
  });

  // Store player in global registry
  players.set(entityId, {
    client,
    username: client.username,
    entityId,
    x: px,
    y: py,
    z: pz,
    yaw,
    pitch
  });

  // Send all existing players to this new player
  players.forEach((player) => {
    if (player.entityId !== entityId) {
      // Send player spawn packet
      client.write('spawn_player', {
        entityId: player.entityId,
        playerUUID: player.username,
        x: player.x,
        y: player.y,
        z: player.z,
        yaw: player.yaw,
        pitch: player.pitch
      });
    }
  });

  // Send welcome message
  client.write('chat', {
    message: JSON.stringify({
      text: `Welcome ${client.username}! Seed: ${WORLD_SEED}`
    }),
    position: 0
  });

  // Broadcast join message to all players
  broadcastChat(`${client.username} joined the server`);

  /**
   * Handle player position updates
   */
  client.on('position', (pos) => {
    px = pos.x;
    py = pos.y;
    pz = pos.z;

    // Update in player registry
    const player = players.get(entityId);
    if (player) {
      player.x = px;
      player.y = py;
      player.z = pz;
    }

    const centerChunk = Math.floor(px / 16);
    console.log(`[POS] Player moved to (${px.toFixed(2)}, ${py.toFixed(2)}, ${pz.toFixed(2)}), chunk: ${centerChunk}`);

    // Load chunks around new position (non-blocking)
    updateChunksForPlayer(px, pz, false).catch(err =>
      console.error('Error updating chunks:', err)
    );

    // Broadcast position to all other players
    broadcastToOthers(entityId, 'entity_teleport', {
      entityId,
      x: px * 32,
      y: py * 32,
      z: pz * 32,
      yaw: yaw,
      pitch: pitch,
      onGround: true
    });
  });

  /**
   * Handle player rotation and position
   */
  client.on('position_look', (data) => {
    px = data.x;
    py = data.y;
    pz = data.z;
    yaw = data.yaw;
    pitch = data.pitch;

    const player = players.get(entityId);
    if (player) {
      player.x = px;
      player.y = py;
      player.z = pz;
      player.yaw = yaw;
      player.pitch = pitch;
    }

    console.log(`[POS_LOOK] Player at (${px.toFixed(2)}, ${py.toFixed(2)}, ${pz.toFixed(2)})`);

    // Load chunks around new position (non-blocking)
    updateChunksForPlayer(px, pz, false).catch(err =>
      console.error('Error updating chunks:', err)
    );

    broadcastToOthers(entityId, 'entity_look_and_relativeMove', {
      entityId,
      dX: 0,
      dY: 0,
      dZ: 0,
      yaw: yaw,
      pitch: pitch,
      onGround: true
    });
  });

  /**
   * Handle chat messages
   */
  client.on('chat', (data) => {
    const message = data.message;
    console.log(`[${client.username}] ${message}`);
    
    // Broadcast chat to all players
    broadcastChat(`<${client.username}> ${message}`);
  });

  /**
   * Handle disconnect
   */
  client.on('end', () => {
    console.log(`${client.username} left the server.`);
    players.delete(entityId);
    
    // Clear chunk update interval
    clearInterval(chunkUpdateInterval);
    
    // Broadcast leave message
    broadcastChat(`${client.username} left the server`);
    
    // Notify all clients of player departure
    broadcastToAllClients('entity_destroy', {
      entityIds: [entityId]
    });
  });
});

server.on('error', (err) => console.error('Server error:', err));
server.on('listening', () => console.log('Minecraft server running on port 25565'));

/**
 * Broadcast a chat message to all connected players
 */
function broadcastChat(message) {
  players.forEach((player) => {
    if (player.client) {
      player.client.write('chat', {
        message: JSON.stringify({
          text: message
        }),
        position: 0
      });
    }
  });
}

/**
 * Broadcast a packet to all players except one
 */
function broadcastToOthers(exceptEntityId, packetName, packetData) {
  players.forEach((player) => {
    if (player.entityId !== exceptEntityId && player.client) {
      try {
        player.client.write(packetName, packetData);
      } catch (err) {
        console.error(`Error broadcasting ${packetName}:`, err);
      }
    }
  });
}

/**
 * Broadcast a packet to all players
 */
function broadcastToAllClients(packetName, packetData) {
  players.forEach((player) => {
    if (player.client) {
      try {
        player.client.write(packetName, packetData);
      } catch (err) {
        console.error(`Error broadcasting ${packetName} to all:`, err);
      }
    }
  });
}

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\nShutting down server...');
  await worldDb.close();
  process.exit(0);
});
