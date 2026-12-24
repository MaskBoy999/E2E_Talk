// AudioWorkletProcessor for relay audio playback.
// Uses SharedArrayBuffer + Atomics for lock-free communication with the main thread.
// Runs on the audio rendering thread with no shared JS heap with the main thread.
class RelayAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();

        // SharedArrayBuffer layout (lock-free, no postMessage):
        //   Int32[0] = writePos  (main thread writes, worklet reads)
        //   Int32[1] = readPos   (worklet writes, main thread reads)
        //   Float32[2..] = ring buffer samples
        this._sharedBuf = null;
        this._sharedInt = null;
        this._sharedFloat = null;
        this._sharedRingLen = 0;

        this._wasSilent = true;
        this._prevTail = 0;
        this._alive = true;
        this._started = false;
        this._readPos = null; // fractional ring position (worklet is the only reader)

        // Output quality tracking (audio thread — no races)
        this._outSamples = 0;
        this._outNonzero = 0;
        this._outSumSq = 0;
        this._outMaxAmp = 0;
        this._outPops = 0;
        this._outMaxPop = 0;

        // Accept SharedArrayBuffer via processorOptions (passed at node construction)
        if (options && options.processorOptions && options.processorOptions.sharedBuffer) {
            this._setupSharedBuffer(options.processorOptions.sharedBuffer);
        }

        this.port.onmessage = (e) => {
            if (e.data && e.data.type === 'stop') {
                this._alive = false;
                return;
            }
            if (e.data && e.data.type === 'getStats') {
                this.port.postMessage({
                    underruns: this._outPops === 0 ? 0 : this._outPops,
                    samples: this._outSamples,
                    rms: this._outNonzero > 0
                        ? Math.sqrt(this._outSumSq / this._outNonzero) : 0,
                    maxAmplitude: this._outMaxAmp,
                    pops: this._outPops,
                    maxPop: this._outMaxPop,
                });
                return;
            }
            // SharedArrayBuffer arrived from main thread
            if (e.data && e.data.type === 'sharedBuffer' && e.data.sharedBuffer) {
                this._setupSharedBuffer(e.data.sharedBuffer);
            }
        };
    }

    _setupSharedBuffer(sharedBuffer) {
        this._sharedBuf = sharedBuffer;
        this._sharedInt = new Int32Array(sharedBuffer);
        this._sharedFloat = new Float32Array(sharedBuffer, 8);
        this._sharedRingLen = this._sharedFloat.length;
        // Do NOT reset the ring positions here. The main thread initialises them
        // before building the node and may already have buffered samples.
        this._readPos = null; // re-read the shared read position on the next frame
    }

    process(inputs, outputs) {
        if (!this._alive) return false;
        if (!outputs || !outputs[0] || !outputs[0][0]) return true;
        const outputData = outputs[0][0];
        const FRAME = outputData.length;
        if (!this._sharedBuf) {
            outputData.fill(0);
            return true;
        }
        return this._processShared(outputData, FRAME);
    }

    _processShared(outputData, FRAME) {
        // The sender's capture clock and this device's output clock are never
        // exactly equal, and the relay delivers frames in bursts. Playing every
        // sample at speed 1 makes any excess accumulate forever: the delay grows
        // for the whole call. Keep the buffer near TARGET_SAMPLES instead by
        // playing faster when the buffer is large, and a little slower when it
        // is low. The speed-up grows with the delay: a small excess plays only
        // slightly faster, a big excess catches up at up to 35 % faster.
        const TARGET_SAMPLES = 4800;      // 100 ms at 48 kHz
        const DEADBAND_SAMPLES = 960;     // 20 ms: no rate change inside this band
        const FAST_GAIN = 0.4;            // speed-up = excess / target * 0.4
        const MAX_FAST_ADJUST = 0.35;     // at most 35 % faster
        const MAX_SLOW_ADJUST = 0.03;     // at most 3 % slower

        const writePos = Atomics.load(this._sharedInt, 0);
        const ringLen = this._sharedRingLen;
        if (this._readPos === null) {
            this._readPos = Atomics.load(this._sharedInt, 1);
        }
        let readPos = this._readPos;
        let avail = (writePos - readPos + ringLen) % ringLen;

        if (!this._started) {
            if (avail < TARGET_SAMPLES) {
                outputData.fill(0);
                return true;
            }
            this._started = true;
        }

        let rate = 1;
        const excess = avail - TARGET_SAMPLES;
        if (excess > DEADBAND_SAMPLES) {
            const adjust = (excess / TARGET_SAMPLES) * FAST_GAIN;
            rate = 1 + Math.min(MAX_FAST_ADJUST, adjust);
        } else if (excess < -DEADBAND_SAMPLES) {
            const adjust = (excess / TARGET_SAMPLES) * FAST_GAIN;
            rate = 1 + Math.max(-MAX_SLOW_ADJUST, adjust);
        }
        const span = FRAME * rate;
        if (avail < span + 1) {
            outputData.fill(this._prevTail);
            this._wasSilent = true;
            return true;
        }

        // Linear interpolation between ring samples for the fractional step.
        let pos = readPos;
        for (let i = 0; i < FRAME; i++) {
            const i0 = Math.floor(pos);
            const frac = pos - i0;
            const a = this._sharedFloat[i0 % ringLen];
            const b = this._sharedFloat[(i0 + 1) % ringLen];
            outputData[i] = a + (b - a) * frac;
            pos += rate;
            if (pos >= ringLen) pos -= ringLen;
        }
        this._readPos = pos;
        Atomics.store(this._sharedInt, 1, Math.floor(pos) % ringLen);

        // Eliminate pops by clamping the sample-to-sample step.
        // For any audio signal, the maximum natural step between consecutive
        // samples is bounded by the Nyquist limit. For a 440Hz sine at 48kHz,
        // max step ~ 0.058. We clamp at 0.05 to stay safely below that.
        // This turns large discontinuities into linear ramps that are inaudible.
        const MAX_STEP = 0.05;
        let prev = this._prevTail;
        for (let i = 0; i < FRAME; i++) {
            const step = outputData[i] - prev;
            if (step > MAX_STEP) {
                outputData[i] = prev + MAX_STEP;
            } else if (step < -MAX_STEP) {
                outputData[i] = prev - MAX_STEP;
            }
            prev = outputData[i];
        }

        this._wasSilent = false;

        // Track output quality (audio thread only — no races)
        for (let i = 0; i < FRAME; i++) {
            const s = outputData[i];
            const abs = s < 0 ? -s : s;
            this._outSamples++;
            if (abs > 0.001) {
                this._outNonzero++;
                this._outSumSq += s * s;
            }
            if (abs > this._outMaxAmp) this._outMaxAmp = abs;
            if (i > 0) {
                const diff = s - outputData[i - 1];
                const absDiff = diff < 0 ? -diff : diff;
                if (absDiff > this._outMaxPop) this._outMaxPop = absDiff;
                if (absDiff > 0.06) this._outPops++;
            }
        }

        this._prevTail = outputData[FRAME - 1];
        return true;
    }
}

registerProcessor('relay-audio-processor', RelayAudioProcessor);
