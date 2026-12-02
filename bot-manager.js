const { Client, GatewayIntentBits, Events, PermissionFlagsBits } = require('discord.js');
// PassThrough is required for audio buffering
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    VoiceConnectionStatus,
    StreamType,
    NoSubscriberBehavior,
    entersState
} = require('@discordjs/voice');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const { PassThrough } = require('stream');

const MAX_BOTS = 15;

class BotManager {
    constructor(io) {
        this.io = io;
        this.bots = [];
        this.tokens = this.loadTokens();
        this.audioDir = path.join(__dirname, 'uploads');
        this.dataDir = path.join(__dirname, 'data');
        this.centralFFmpeg = null;
        this.joinInProgress = false;
        this.pendingPlayback = null;
        this.pendingStartTimer = null;

        if (!fs.existsSync(this.audioDir)) fs.mkdirSync(this.audioDir, { recursive: true });
        if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });

        this.globalConfig = {
            volume: 100,
            bass: 0,
            speed: 1.0,
            loop: false,
            currentAudio: null,
            currentVC: null,
        };

        // Keep the source paused until a ready voice connection can receive it.
        this.masterPlayer = createAudioPlayer({
            behaviors: { noSubscriber: NoSubscriberBehavior.Pause }
        });

        // ── PLAYER STATE LOGGING ─────────────────────────────────────────────
        this.masterPlayer.on(AudioPlayerStatus.Idle, () => {
            console.log('[Player] ⏹ State → IDLE');
            if (this.globalConfig.loop && this.globalConfig.currentAudio) {
                console.log('[Player] 🔁 Loop enabled, restarting...');
                setTimeout(() => this.playAll(this.globalConfig.currentAudio), 500);
            } else {
                this.globalConfig.currentAudio = null;
                this.globalConfig.currentTime = 0;
                this.broadcastStatus();
            }
        });

        this.masterPlayer.on(AudioPlayerStatus.Buffering, () => {
            console.log('[Player] ⏳ State → BUFFERING (reading first frames...)');
        });

        this.masterPlayer.on(AudioPlayerStatus.Playing, () => {
            console.log(`[Player] ▶ State → PLAYING | Ready voice connections: ${this.masterPlayer.playable.length}/${this.bots.length}`);
        });

        this.masterPlayer.on(AudioPlayerStatus.AutoPaused, () => {
            console.log('[Player] ⚠ State → AUTO-PAUSED (waiting for a ready voice connection)');
        });

        this.masterPlayer.on(AudioPlayerStatus.Paused, () => {
            console.log('[Player] ⏸ State → PAUSED');
        });

        this.masterPlayer.on('error', (err) => {
            console.error(`[Player] ❌ ERROR: ${err.message}`);
            console.error(`[Player] ❌ Resource: ${err.resource?.metadata ?? 'unknown'}`);
            this.globalConfig.currentAudio = null;
            this.broadcastStatus();
        });

        this.masterPlayer.on('stateChange', (oldState, newState) => {
            if (oldState.status !== newState.status) {
                console.log(`[Player] 🔄 ${oldState.status} → ${newState.status}`);
            }
        });

        this.loadConfig();
    }

    loadTokens() {
        let tokens = [];
        if (process.env.BOT_TOKENS) {
            process.env.BOT_TOKENS.split(',').forEach(t => { if (t.trim()) tokens.push(t.trim()); });
        } else {
            for (let i = 0; i < 30; i++) {
                const t = process.env[`BOT_TOKEN_${i}`];
                if (t) tokens.push(t.trim());
            }
        }
        if (tokens.length > MAX_BOTS) {
            console.warn(`[System] ${tokens.length} tokens configured; only the first ${MAX_BOTS} bots will start.`);
            tokens = tokens.slice(0, MAX_BOTS);
        }
        console.log(`[System] Loaded ${tokens.length} bot tokens (maximum ${MAX_BOTS})`);
        return tokens;
    }

    loadConfig() {
        const p = path.join(this.dataDir, 'config.json');
        if (fs.existsSync(p)) {
            try { this.globalConfig = { ...this.globalConfig, ...JSON.parse(fs.readFileSync(p, 'utf8')) }; } catch {}
        }
    }

    saveConfig() {
        try { fs.writeFileSync(path.join(this.dataDir, 'config.json'), JSON.stringify(this.globalConfig, null, 2)); } catch {}
    }

    async init() {
        console.log(`[System] Initializing ${this.tokens.length} bots...`);
        for (let i = 0; i < this.tokens.length; i++) {
            const botId = i;
            const client = new Client({
                intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
                makeCache: () => new Map(),
                rest: { retries: 3, timeout: 15000 }
            });
            const bot = { id: botId, client, connection: null, isOnline: false, tag: `Bot ${botId + 1}` };
            this.setupEvents(bot);
            this.bots.push(bot);
            try {
                await client.login(this.tokens[i]);
                await new Promise(r => setTimeout(r, 5500)); // Discord: 1 identify per 5s
            } catch (err) {
                console.error(`[Bot ${botId + 1}] Login failed: ${err.message}`);
            }
        }
        console.log('[System] All bots initialized.');
    }

    setupEvents(bot) {
        bot.client.on(Events.ClientReady, () => {
            bot.isOnline = true;
            bot.tag = bot.client.user.tag;
            console.log(`[Bot ${bot.id + 1}] ONLINE as ${bot.tag}`);
            this.broadcastStatus();
        });
        bot.client.on(Events.Error, (err) => console.error(`[Bot ${bot.id + 1}] ${err.message}`));
    }

    broadcastStatus() {
        const mem = process.memoryUsage();
        this.io.emit('botStatus', {
            bots: this.bots.map(b => ({
                id: b.id,
                tag: b.tag || `Bot ${b.id + 1}`,
                isOnline: b.isOnline,
                isJoined: !!b.connection && b.connection.state.status === VoiceConnectionStatus.Ready,
                status: this.masterPlayer.state.status
            })),
            config: this.globalConfig,
            usage: { mem }
        });
    }

    async joinVC(input) {
        const channelId = String(input).replace(/\D/g, '');
        if (!channelId) return;
        if (this.joinInProgress) {
            console.warn('[System] A voice connection batch is already in progress.');
            return;
        }

        const trackToRestart = this.globalConfig.currentAudio
            ? { filename: this.globalConfig.currentAudio, startTime: 0 }
            : this.pendingPlayback;
        if (this.globalConfig.currentAudio) this.stopAll();
        this.pendingPlayback = trackToRestart;
        this.joinInProgress = true;
        this.globalConfig.currentVC = channelId;
        this.saveConfig();

        const onlineBots = this.bots.filter(b => b.isOnline);
        console.log(`[System] Joining ${onlineBots.length}/${this.bots.length} bots to channel ${channelId}...`);

        // Join concurrently, but subscribe only once each connection can send audio.
        const results = await Promise.allSettled(onlineBots.map(async (bot) => {
            try {
                const channel = await bot.client.channels.fetch(channelId);
                if (!channel) throw new Error('Channel not found');

                if (bot.connection && bot.connection.state.status !== VoiceConnectionStatus.Destroyed) {
                    bot.connection.destroy();
                    bot.connection = null;
                }

                // group: bot.client.user.id is REQUIRED.
                // Without it, all bots share one connection slot (keyed by guildId)
                // and overwrite each other → only the last bot stays connected.
                const connection = joinVoiceChannel({
                    channelId: channel.id,
                    guildId: channel.guild.id,
                    adapterCreator: channel.guild.voiceAdapterCreator,
                    selfDeaf: true,
                    group: bot.client.user.id
                });
                bot.connection = connection;

                // Auto-reconnect on disconnect
                connection.on(VoiceConnectionStatus.Disconnected, async () => {
                    try {
                        await Promise.race([
                            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
                            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
                        ]);
                    } catch {
                        if (bot.connection === connection) {
                            try { connection.destroy(); } catch {}
                            bot.connection = null;
                            this.broadcastStatus();
                        }
                    }
                });

                await entersState(connection, VoiceConnectionStatus.Ready, 60_000);
                const permissions = channel.permissionsFor(bot.client.user);
                if (!permissions || !permissions.has(PermissionFlagsBits.Speak)) {
                    throw new Error(`Missing Speak permission in voice channel ${channel.name}`);
                }
                connection.subscribe(this.masterPlayer);
                console.log(`[Bot ${bot.id + 1}] Voice connection ready and subscribed ✓`);
            } catch (err) {
                if (bot.connection) {
                    try { bot.connection.destroy(); } catch {}
                    bot.connection = null;
                }
                console.error(`[Bot ${bot.id + 1}] Failed: ${err.message}`);
                throw err;
            }
        }));

        const joined = results.filter(r => r.status === 'fulfilled').length;
        const failed = this.bots.length - joined;
        this.joinInProgress = false;
        console.log(`[System] Join complete — ${joined}/${this.bots.length} bots ready, ${failed} failed.`);
        this.broadcastStatus();
        if (joined === 0) {
            console.error('[Audio] No bots joined the voice channel. Playback is waiting for at least one bot.');
            return;
        }

        if (this.pendingPlayback) {
            const playback = this.pendingPlayback;
            this.pendingPlayback = null;
            console.log(`[Sync] Starting ${playback.filename} with ${joined} joined bots.`);
            this.playAll(playback.filename, playback.startTime);
        }
        if (failed > 0) console.warn(`[Audio] Playback will use the ${joined} bots that joined successfully.`);
    }

    async disconnectAll() {
        this.globalConfig.currentVC = null;
        this.saveConfig();
        this.stopAll();
        for (const bot of this.bots) {
            if (bot.connection) {
                try { bot.connection.destroy(); } catch {}
                bot.connection = null;
            }
        }
        this.broadcastStatus();
    }

    getFFmpegArgs(filePath, startTime = 0) {
        const args = [
            '-probesize', '128k',
            '-analyzeduration', '2000000',
            '-nostats',
            '-threads', '1',
            '-fflags', '+discardcorrupt',
        ];
        if (startTime > 0) args.push('-ss', String(startTime));
        args.push('-i', filePath, '-map', '0:a:0');

        const filters = [];
        if (this.globalConfig.bass > 0) filters.push(`bass=g=${this.globalConfig.bass}:f=60:w=0.5`);
        if (this.globalConfig.speed !== 1.0) filters.push(`atempo=${this.globalConfig.speed}`);
        filters.push(`volume=${this.globalConfig.volume / 100}`);
        if (filters.length > 0) args.push('-af', filters.join(','));

        // Use Ogg Opus format (libopus) for zero-JS encoding.
        // -flush_packets 1 and -page_duration 20000 forces FFmpeg to stream the data
        // continuously every 20ms instead of buffering the whole file in memory.
        args.push(
            '-vn',
            '-c:a', 'libopus',
            '-application', 'audio',
            '-compression_level', '5',
            '-b:a', '96k',
            '-f', 'opus',
            '-flush_packets', '1',
            '-page_duration', '20000',
            'pipe:1'
        );
        return args;
    }

    playAll(audioFileName, startTime = 0) {
        const filePath = path.join(this.audioDir, audioFileName);
        if (!fs.existsSync(filePath)) {
            console.error(`[Audio] ❌ File not found: ${audioFileName}`);
            return;
        }
        if (this.joinInProgress) {
            this.pendingPlayback = { filename: audioFileName, startTime };
            console.log(`[Sync] Queued ${audioFileName}; voice join batch is still completing.`);
            this.broadcastStatus();
            return;
        }

        const readyBots = this.masterPlayer.playable.length;
        if (readyBots === 0) {
            this.pendingPlayback = { filename: audioFileName, startTime };
            console.log(`[Sync] Queued ${audioFileName}; waiting for a bot to join the voice channel.`);
            this.broadcastStatus();
            return;
        }

        this.pendingPlayback = null;
        if (this.pendingStartTimer) {
            clearTimeout(this.pendingStartTimer);
            this.pendingStartTimer = null;
        }
        this.globalConfig.currentAudio = audioFileName;
        this.globalConfig.currentTime = startTime;
        this.saveConfig();

        if (this.centralFFmpeg) {
            try { this.centralFFmpeg.kill('SIGKILL'); } catch {}
            this.centralFFmpeg = null;
        }

        const args = this.getFFmpegArgs(filePath, startTime);

        let ffmpegCmd = 'ffmpeg';
        try {
            const s = require('ffmpeg-static');
            if (s && fs.existsSync(s)) ffmpegCmd = s;
        } catch {}

        // STEP 1: Print exact FFmpeg command so we can verify it
        console.log(`[FFmpeg] CMD: ${ffmpegCmd} ${args.join(' ')}`);
        this.centralFFmpeg = spawn(ffmpegCmd, args);

        // STEP 2: Detect spawn failure
        this.centralFFmpeg.on('error', (err) => {
            console.error(`[FFmpeg] ❌ Spawn error: ${err.message}`);
        });

        // STEP 3: Stream stderr LIVE line-by-line (codec errors, file issues, etc.)
        this.centralFFmpeg.stderr.on('data', (chunk) => {
            chunk.toString().split('\n').forEach(line => {
                if (line.trim()) console.log(`[FFmpeg] ${line.trim()}`);
            });
        });

        // STEP 4: Exit code
        this.centralFFmpeg.on('close', (code, signal) => {
            console.log(`[FFmpeg] Closed — code=${code} signal=${signal}`);
        });

        // STEP 5: Track how many bytes FFmpeg outputs
        let firstChunk = true;
        let playbackTimer = null;
        const bufferedOutput = new PassThrough({ highWaterMark: 64 * 1024 });
        this.centralFFmpeg.stdout.on('data', (chunk) => {
            if (firstChunk) {
                firstChunk = false;
                console.log(`[FFmpeg] ✅ First OggOpus chunk: ${chunk.length} bytes`);
            }
        });
        this.centralFFmpeg.stdout.pipe(bufferedOutput);

        // STEP 6: How many bots are ready to receive audio
        console.log(`[Audio] Creating resource (OggOpus) | ${this.masterPlayer.playable.length}/${this.bots.length} bots subscribed`);

        const resource = createAudioResource(bufferedOutput, {
            inputType: StreamType.OggOpus,
            inlineVolume: false
        });

        // Prebuffer enough Opus data to absorb small Render CPU spikes, then
        // deliver the same packet stream to every subscribed voice connection.
        const startPlayback = () => {
            this.pendingStartTimer = null;
            if (playbackTimer) clearTimeout(playbackTimer);
            if (this.masterPlayer.playable.length === 0) return;
            this.masterPlayer.play(resource);
            console.log(`[Audio] ✅ player.play() called for: ${audioFileName}`);
            console.log(`[Sync] All ${this.masterPlayer.playable.length} ready bots receive the same stream.`);
            this.broadcastStatus();
        };
        playbackTimer = setTimeout(startPlayback, 750);
        this.pendingStartTimer = playbackTimer;
    }

    stopAll() {
        this.pendingPlayback = null;
        if (this.pendingStartTimer) {
            clearTimeout(this.pendingStartTimer);
            this.pendingStartTimer = null;
        }
        this.globalConfig.currentAudio = null;
        if (this.centralFFmpeg) {
            try { this.centralFFmpeg.kill('SIGKILL'); } catch {}
            this.centralFFmpeg = null;
        }
        try { this.masterPlayer.stop(true); } catch {}
        this.broadcastStatus();
    }

    seek(seconds) {
        if (!this.globalConfig.currentAudio) return;
        const current = this.globalConfig.currentTime || 0;
        this.globalConfig.currentTime = Math.max(0, current + seconds);
        this.playAll(this.globalConfig.currentAudio, this.globalConfig.currentTime);
    }

    updateConfig(newConfig) {
        this.globalConfig = { ...this.globalConfig, ...newConfig };
        this.saveConfig();
        if (this.globalConfig.currentAudio) {
            this.playAll(this.globalConfig.currentAudio);
        } else {
            this.broadcastStatus();
        }
    }
}

module.exports = BotManager;
