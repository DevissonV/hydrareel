import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, copyFile, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { FfmpegRenderingAdapter, verifyRenderedMp4 } from '../src/features/rendering/infrastructure/ffmpeg-rendering.adapter';
import { FfmpegMediaAdapter } from '../src/features/media/infrastructure/ffmpeg-media.adapter';
import { selectWithEditorialRecovery } from '../src/features/jobs/application/editorial-recovery';
import { ProcessJobUseCase } from '../src/features/jobs/application/process-job.use-case';
import { GetJobUseCase } from '../src/features/jobs/application/get-job.use-case';
import { Job } from '../src/features/jobs/domain/job.entity';
import { buildLayoutPreflight } from '../src/features/rendering/domain/composition';

const ffmpegAvailable = (() => { try { execFileSync('ffmpeg',['-version']); execFileSync('ffprobe',['-version']); return true; } catch { return false; } })();
const transcript = {
  text: 'Este ejemplo sirve para verificar', duration: 5, model: 'test',
  words: ['Este', 'ejemplo', 'sirve', 'para', 'verificar'].map((word, i) => ({ word, start: 0.2 + i * 0.6, end: 0.6 + i * 0.6 })),
  segments: [{ start: 0.2, end: 3, text: 'Este ejemplo sirve para verificar' }],
};
const emptyBrain = () => ({
  select: vi.fn(async () => ({ clips: [] })), review: vi.fn(async () => ({ clips: [] })), selectMore: vi.fn(async () => ({ clips: [] })),
});
describe('short footage recovery and media gate', () => {
  it('creates a factual sub-eight-second fallback without calling paid selection', async () => {
    const brain = emptyBrain();
    const result = await selectWithEditorialRecovery(brain, transcript);
    expect(result.reviewed.clips).toHaveLength(1);
    expect(result.reviewed.clips[0].hook).toBe(transcript.text);
    expect(brain.select).not.toHaveBeenCalled();
    expect(brain.review).not.toHaveBeenCalled();
  });
  it('recovers from no selected clips in a 20-second upload, without another paid call', async () => {
    const brain = emptyBrain();
    const result = await selectWithEditorialRecovery(brain, { ...transcript, duration: 20 });
    expect(result.reviewed.clips).toHaveLength(1);
    expect(brain.selectMore).not.toHaveBeenCalled();
  });
  it('does not fabricate speech when input has no truthful timing', async () => {
    const brain = emptyBrain();
    const result = await selectWithEditorialRecovery(brain, { ...transcript, words: [], segments: [], text: '' });
    expect(result.reviewed.clips).toEqual([]);
  });
  it.skipIf(!ffmpegAvailable)('renders original synthetic video to a valid 9:16 downloadable-format MP4 and rejects invalid output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hydra-real-render-'));
    try {
      const source = join(dir, 'source.mp4');
      const output = join(dir, 'output.mp4');
      const ass = join(dir, 'captions.ass');
      // Synthetic visual and silent audio; transcript is a deterministic test fixture, not an AI claim.
      execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=15','-f','lavfi','-i','anullsrc=r=44100:cl=mono','-t','5','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-c:a','aac', source]);
      const result = await selectWithEditorialRecovery(emptyBrain(), transcript);
      const clip = result.reviewed.clips[0];
      const adapter = new FfmpegRenderingAdapter();
      const plan = adapter.createPlan(transcript, clip, 'tiktok');
      expect(buildLayoutPreflight(plan.composition!).status).toBe('PASS');
      expect(await adapter.writeSubtitles(ass, transcript, clip, { hook: clip.hook, plan })).toBeGreaterThan(0);
      // Exercise the same use case as the upload endpoint with the actual media and
      // rendering adapters; replace S3 and transcription only with deterministic fixtures.
      const job = new Job(randomUUID(), 'synthetic.mp4', 'sources/synthetic.mp4', 'video/mp4', randomUUID());
      job.transition('UPLOADED');
      const persistence = { get: async () => job, save: async () => undefined };
      const storage = {
        downloadToFile: async (_key: string, file: string) => copyFile(source, file),
        getJson: async () => undefined, putJson: async () => undefined,
        uploadFile: async (_key: string, file: string) => copyFile(file, output),
        createDownloadUrl: async () => output,
      };
      const pipeline = Object.create(ProcessJobUseCase.prototype);
      Object.assign(pipeline, {
        config: { maxVideoMinutes: 1, maxClipsPerJob: 3, openaiClipModel: 'test' },
        jobs: persistence, storage, media: new FfmpegMediaAdapter(),
        transcription: { transcribe: async () => transcript }, clipBrain: emptyBrain(),
        rendering: adapter, activeRenderControllers: new Map(),
        renderGate: { acquire: async () => () => undefined },
      });
      await pipeline.run(job.id);
      expect(job.status, job.error).toBe('COMPLETED');
      const download = await new GetJobUseCase(persistence as any, storage as any).execute(job.id);
      expect(download.clips).toHaveLength(1);
      expect(download.clips[0].captionCueCount).toBeGreaterThan(0);
      expect(download.clips[0].preflight?.status).toBe('PASS');
      const meta = await new FfmpegMediaAdapter().probe(output);
      expect(meta).toMatchObject({ width: 1080, height: 1920, videoCodec: 'h264', audioCodec: 'aac', hasAudio: true });
      expect(Math.abs(meta.durationSeconds - plan.outputDuration)).toBeLessThan(0.75);
      const downloaded = join(dir, 'download.mp4');
      await copyFile(download.clips[0].url, downloaded);
      expect((await readFile(downloaded)).length).toBeGreaterThan(1000);
      await verifyRenderedMp4(downloaded, plan.outputDuration);
      await expect(verifyRenderedMp4(source, 5)).rejects.toThrow('MP4 generado');
      await writeFile(downloaded, Buffer.from('not a video'));
      await expect(verifyRenderedMp4(downloaded, plan.outputDuration)).rejects.toThrow();
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60000);
});
