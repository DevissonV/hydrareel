import { BadRequestException, Inject, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CONFIG, HydraConfig } from '../../../config';
import { jobLog } from '../../../logger';
import { JOB_REPOSITORY, JobRepository } from './job.repository';
import { OBJECT_STORAGE, ObjectStoragePort } from '../../storage/application/object-storage.port';
import { MEDIA_PORT, MediaPort } from '../../media/application/media.port';
import { TRANSCRIPTION_PORT, TranscriptionPort } from '../../transcription/application/transcription.port';
import { CLIP_BRAIN_PORT, ClipBrainPort } from '../../clip-brain/application/clip-brain.port';
import { RENDERING_PORT, RenderingPort } from '../../rendering/application/rendering.port';
import { validateMediaDuration } from './input-validation';
import { RenderGate } from './render-gate';
import { emptyProjectMetrics } from '../domain/project-metrics';
import { buildLayoutPreflight } from '../../rendering/domain/composition';
import { HeavyWorkQueue } from './heavy-work-queue';
import { inspectVisualContext } from '../../clip-brain/application/visual-context';
import { approvalTranscriptHash, selectWithEditorialRecovery, ShortPackagingCache } from './editorial-recovery';
import { watchMemoryPressure } from './memory-pressure';

@Injectable()
export class ProcessJobUseCase implements OnModuleInit {
  private runningJobId?: string;
  private queueDraining = false;
  private readonly activeRenderControllers = new Map<string, AbortController>();

  constructor(
    @Inject(CONFIG) private readonly config: HydraConfig,
    @Inject(JOB_REPOSITORY) private readonly jobs: JobRepository,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStoragePort,
    @Inject(MEDIA_PORT) private readonly media: MediaPort,
    @Inject(TRANSCRIPTION_PORT) private readonly transcription: TranscriptionPort,
    @Inject(CLIP_BRAIN_PORT) private readonly clipBrain: ClipBrainPort,
    @Inject(RENDERING_PORT) private readonly rendering: RenderingPort,
    private readonly renderGate: RenderGate,
    private readonly heavyWork: HeavyWorkQueue,
  ) {}

  onModuleInit(): void {
    setImmediate(() => void this.recoverPendingJobs());
    setImmediate(() => void this.cleanupStaleUploads());
    const timer = setInterval(() => void this.cleanupStaleUploads(), 60*60*1000);
    timer.unref();
  }

  private async cleanupStaleUploads(): Promise<void> {
    try {
      const cutoff = new Date(Date.now()-this.config.staleUploadRetentionHours*60*60*1000);
      for (const job of await this.jobs.listStaleUploads(cutoff)) {
        if (job.upload?.uploadId) {
          await this.storage.abortMultipart(job.sourceKey, job.upload.uploadId).catch(()=>undefined);
        }
        await this.storage.deletePrefix('sources/'+job.id+'/').catch(()=>0);
        job.transition('CANCELLED');
        job.error='La subida caducó por inactividad';
        await this.jobs.save(job);
        jobLog(job.id,'stale_upload_cleaned');
      }
    } catch (error) {
      jobLog('system','stale_upload_cleanup_failed',{ error: String(error) });
    }
  }

  private async recoverPendingJobs(): Promise<void> {
    if (this.runningJobId) return;
    const pending = (await this.jobs.listActive())
      .filter((job) => job.status !== 'UPLOADING')
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());

    for (const job of pending) {
      if (this.runningJobId) break;
      jobLog(job.id, 'startup_recovery_started', { previousStatus: job.status });
      job.recoverForRetry();
      await this.storage.deletePrefix(`outputs/${job.id}/`).catch(() => 0);
      await this.jobs.save(job);
      this.runningJobId = job.id;
      try {
        await this.heavyWork.enqueue(`job:${job.id}`, () => this.run(job.id), { priority: 10 });
      } finally {
        if (this.runningJobId === job.id) this.runningJobId = undefined;
      }
    }
    this.kickQueue();
  }

  private editorialReasons(usage: unknown): string[] {
    if (!usage || typeof usage !== 'object') return [];
    const reasons = (usage as { rejectionReasons?: unknown }).rejectionReasons;
    return Array.isArray(reasons) ? reasons.filter((v): v is string => typeof v === 'string').map(v=>v.slice(0, 180)) : [];
  }

  async cancel(jobId: string, clientId: string | undefined): Promise<{ status: string }> {
    if (!clientId) throw new BadRequestException('Identificador de cliente requerido');
    const job = await this.jobs.get(jobId);
    if (!job || job.clientId !== clientId) throw new NotFoundException('Proyecto no encontrado');
    if (job.status === 'CANCELLED') return { status: 'CANCELLED' };
    if (job.status === 'COMPLETED' || job.status === 'NO_CLIPS' || job.status === 'FAILED') {
      throw new BadRequestException('El proyecto ya terminó');
    }
    job.transition('CANCELLED');
    this.activeRenderControllers.get(job.id)?.abort();
    await this.jobs.save(job);
    if (job.upload?.uploadId) {
      await this.storage.abortMultipart(job.sourceKey, job.upload.uploadId).catch(error => {
        jobLog(job.id, 'multipart_abort_failed', { error: String(error) });
      });
    }
    jobLog(job.id, 'cancellation_requested', { jobId });
    return { status: 'CANCELLED' };
  }

  private ensureNotCancelled(job: { status: string }): void {
    if (job.status === 'CANCELLED') throw new Error('HYDRA_JOB_CANCELLED');
  }

  async queueBatch(jobIds: string[], clientId: string | undefined): Promise<{ accepted: boolean; jobIds: string[] }> {
    if (!clientId || !Array.isArray(jobIds) || !jobIds.length || jobIds.length > 3 ||
      new Set(jobIds).size !== jobIds.length) throw new BadRequestException('Lote inválido');
    const jobs = await Promise.all(jobIds.map(id=>this.jobs.get(id)));
    if (jobs.some(job=>!job || job.clientId !== clientId)) throw new NotFoundException('Proyecto no encontrado');
    for (const job of jobs) {
      if (!job) continue;
      if (job.status !== 'UPLOADING' && job.status !== 'UPLOADED' &&
          job.status !== 'TRANSCRIBING' && job.status !== 'ANALYZING' &&
          job.status !== 'RENDERING' && job.status !== 'COMPLETED') {
        throw new BadRequestException('Un trabajo está cancelado o fallido');
      }
      // Validate the WHOLE batch before changing any state or starting any compute.
      if (job.status === 'UPLOADING') {
        const size = await this.storage.objectSize(job.sourceKey);
        if (!size || (job.upload?.sizeBytes && size !== job.upload.sizeBytes)) {
          throw new BadRequestException('Uno de los videos aún no terminó de subir');
        }
      }
    }
    for (const job of jobs) {
      if (!job || job.status !== 'UPLOADING') continue;
      job.transition('UPLOADED');
      await this.jobs.save(job);
    }
    this.kickQueue();
    return { accepted: true, jobIds };
  }

  async markUploadedAndStart(jobId: string): Promise<void> {
    const job = await this.jobs.get(jobId);
    if (!job) throw new NotFoundException('Job no encontrado');
    if (job.status !== 'UPLOADING') throw new Error(`Job no está en UPLOADING: ${job.status}`);
    job.transition('UPLOADED');
    await this.jobs.save(job);
    jobLog(job.id, 'job_queued');
    this.kickQueue();
  }

  private kickQueue(): void {
    setImmediate(() => void this.drainQueue());
  }

  private async drainQueue(): Promise<void> {
    if (this.queueDraining || this.runningJobId) return;
    this.queueDraining = true;
    try {
      for (;;) {
        if (this.runningJobId) return;
        const queued = (await this.jobs.listActive())
          .filter((job) => job.status === 'UPLOADED')
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        const next = queued[0];
        if (!next) return;

        this.runningJobId = next.id;
        jobLog(next.id, 'queue_processing_started', { queuedAhead: 0 });
        try {
          await this.heavyWork.enqueue(`job:${next.id}`, () => this.run(next.id), { priority: 10 });
        } finally {
          if (this.runningJobId === next.id) this.runningJobId = undefined;
        }
      }
    } finally {
      this.queueDraining = false;
    }
  }

  private async run(jobId: string): Promise<void> {
    const job = await this.jobs.get(jobId);
    if (!job) return;
    const started = Date.now();
    const dir = path.join(os.tmpdir(), 'hydrareel', job.id);
    const sourcePath = path.join(dir, `source.${job.sourceKey.split('.').pop() ?? 'mp4'}`);
    const audioPath = path.join(dir, 'audio.mp3');
    try {
      this.ensureNotCancelled(job);
      await mkdir(dir, { recursive: true });
      jobLog(job.id, 'processing_started');
      await this.storage.downloadToFile(job.sourceKey, sourcePath);
      const sourceMeta = await this.media.probe(sourcePath);
      validateMediaDuration(sourceMeta.durationSeconds, this.config.maxVideoMinutes);
      if (!sourceMeta.hasAudio) throw new Error('El video no contiene audio');
      if (!sourceMeta.width || !sourceMeta.height) throw new Error('Resolución de video inválida');
      job.sourceDuration = sourceMeta.durationSeconds;
      jobLog(job.id, 'source_validated', { sourceDuration: sourceMeta.durationSeconds, resolution: `${sourceMeta.width}x${sourceMeta.height}`, codec: sourceMeta.videoCodec, audioCodec: sourceMeta.audioCodec });

      this.ensureNotCancelled(job);
      job.transition('TRANSCRIBING');
      await this.jobs.save(job);
      const t0 = Date.now();
      const transcriptKey = `transcripts/${job.id}/transcript.json`;
      let transcript;
      let transcriptReused = false;
      let shortPackagingCache: ShortPackagingCache | undefined;
      try {
        const cached = await this.storage.getJson<any>(transcriptKey);
        if (cached && (cached.segments?.length || cached.words?.length)) {
          transcript = {
            text: String(cached.text ?? ''),
            duration: Number(cached.duration ?? sourceMeta.durationSeconds),
            words: Array.isArray(cached.words) ? cached.words : [],
            segments: Array.isArray(cached.segments) ? cached.segments : [],
            model: String(cached.model ?? 'whisper-1'),
            usage: cached.usage,
          };
          shortPackagingCache = cached.shortPackagingCache;
          transcriptReused = true;
        }
      } catch {
        transcript = undefined;
      }
      if (!transcript) {
        await this.media.extractAudio(sourcePath, audioPath);
        transcript = await this.transcription.transcribe(audioPath);
        await this.storage.putJson(transcriptKey, {
          jobId: job.id,
          duration: transcript.duration,
          text: transcript.text,
          words: transcript.words,
          segments: transcript.segments,
          model: transcript.model,
          usage: transcript.usage,
        });
      }
      job.timings.transcriptionDurationMs = Date.now() - t0;
      job.usage.transcription = transcriptReused ? { reused: true, previous: transcript.usage } : transcript.usage;
      jobLog(job.id, transcriptReused ? 'transcription_reused' : 'transcription_completed', { transcriptionDurationMs: job.timings.transcriptionDurationMs, words: transcript.words.length, segments: transcript.segments.length, model: transcript.model });

      this.ensureNotCancelled(job);
      job.transition('ANALYZING');
      await this.jobs.save(job);
      const a0 = Date.now();
      const visualContext = await inspectVisualContext(sourcePath, transcript, this.config);
      jobLog(job.id, 'visual_context_checked', { enriched: Boolean(visualContext) });
      const editorial = await selectWithEditorialRecovery(this.clipBrain, transcript, visualContext, shortPackagingCache);
      if ((editorial.reviewed.usage as any)?.packaging?.mode === 'semantic_packaging' && editorial.reviewed.clips.length===1) {
        // Persist on the existing transcript record before rendering so retrying a failed
        // export does not pay for the same social packaging again.
        try {
          await this.storage.putJson(transcriptKey, {jobId:job.id,...transcript,
            shortPackagingCache:{version:1,transcriptHash:approvalTranscriptHash(transcript),clip:editorial.reviewed.clips[0]}});
        } catch { jobLog(job.id,'short_packaging_cache_write_failed'); }
      }
      const { selected, reviewed, recovery } = editorial;
      job.timings.analysisDurationMs = Date.now() - a0;
      job.usage.analysis = {
        selection: selected.usage,
        editorialReview: recovery ? (await recovery.initialReview.usage) : reviewed.usage,
        recoverySelection: recovery?.selected.usage,
        recoveryReview: recovery?.reviewed.usage,
        recoveryAttempted: Boolean(recovery),
      };
      jobLog(job.id, 'analysis_completed', {
        analysisDurationMs: job.timings.analysisDurationMs,
        candidatesSelected: selected.clips.length,
        candidatesApproved: reviewed.clips.length,
        recoveryAttempted: Boolean(recovery),
        recoveredClips: recovery?.reviewed.clips.length ?? 0,
        model: this.config.openaiClipModel,
        selectionMode: (reviewed.usage as any)?.mode ?? 'editorial_ai',
      });
      this.ensureNotCancelled(job);
      if (!reviewed.clips.length) {
        const reasons = [
          ...this.editorialReasons((job.usage.analysis as any)?.editorialReview),
          ...this.editorialReasons(recovery?.reviewed.usage),
        ].slice(0, 3);
        const message = transcript.duration < 8
          ? 'El video es muy corto o no contiene suficientes palabras con timestamps para editar un fragmento útil.'
          : reasons.length
          ? 'Hydra no encontró clips publicables después de una revisión adicional. Motivos: ' + reasons.join(' | ')
          : 'Hydra revisó el video dos veces y no encontró un momento que cumpliera los criterios editoriales.';
        job.error = message.slice(0, 700);
        job.timings.totalDurationMs = Date.now() - started;
        const completedAt = new Date().toISOString();
        const metrics = emptyProjectMetrics();
        metrics.initialProcessingDurationMs = job.timings.totalDurationMs;
        await this.storage.putJson(`clients/${job.clientId}/jobs/${job.id}.json`, {
          id: job.id, clientId: job.clientId, originalFileName: job.originalFileName,
          sourceKey: job.sourceKey, sourceDuration: job.sourceDuration,
          createdAt: job.createdAt.toISOString(), completedAt,
          processingDurationMs: job.timings.totalDurationMs, metrics,
          clips: [], editorialReasons: reasons,
        });
        job.transition('NO_CLIPS');
        await this.jobs.save(job);
        jobLog(job.id, 'job_no_clips', {
          candidatesSelected: selected.clips.length,
          recoveryAttempted: Boolean(recovery),
          recoveryCandidates: recovery?.selected.clips.length ?? 0,
          analysisDurationMs: job.timings.analysisDurationMs,
          usage: job.usage,
        });
        return;
      }
      job.transition('RENDERING');
      await this.jobs.save(job);
      const r0 = Date.now();
      const releaseRender = await this.renderGate.acquire(`job:${job.id}`);
      const renderController = new AbortController();
      this.activeRenderControllers.set(job.id, renderController);
      const stopMemoryWatch = watchMemoryPressure(job.id);
      try {
      this.ensureNotCancelled(job);
      for (const [index, clip] of reviewed.clips.slice(0, this.config.maxClipsPerJob).entries()) {
      this.ensureNotCancelled(job);
        const number = String(index + 1).padStart(2, '0');
        const subtitlesPath = path.join(dir, `clip-${number}.ass`);
        const outputPath = path.join(dir, `clip-${number}.mp4`);
        const framing = sourceMeta.width / sourceMeta.height > 0.82 ? 'subject-safe' as const : 'fill' as const;
        const plan = this.rendering.createPlan(transcript, clip, 'tiktok');
        const captionStyle = plan.composition?.identity ?? 'clean';
        const captionCueCount = await this.rendering.writeSubtitles(subtitlesPath, transcript, clip, {
          hook: clip.hook,
          captionStyle,
          platform: 'tiktok',
          plan,
        });
        await this.rendering.render(sourcePath, outputPath, subtitlesPath, clip, {
          sourceWidth: sourceMeta.width,
          sourceHeight: sourceMeta.height,
          hook: clip.hook,
          captionStyle,
          platform: 'tiktok',
          plan,
          signal: renderController.signal,
        });
        const outputMeta = await this.media.probe(outputPath);
        if (outputMeta.width !== 1080 || outputMeta.height !== 1920) throw new Error(`Clip ${number} no es 1080x1920`);
        if (outputMeta.videoCodec !== 'h264') throw new Error(`Clip ${number} no es H.264`);
        if (!outputMeta.hasAudio || outputMeta.audioCodec !== 'aac') throw new Error(`Clip ${number} no tiene AAC`);
        const key = `outputs/${job.id}/clip-${number}.mp4`;
        this.ensureNotCancelled(job);
      await this.storage.uploadFile(key, outputPath, 'video/mp4');
        job.clips.push({
          index: index + 1,
          key,
          generatedAt: new Date().toISOString(),
          title: clip.title,
          hook: clip.hook,
          socialCaption: clip.socialCaption,
          hashtags: clip.hashtags,
          emphasisTerms: clip.emphasisTerms,
          magicEdit: {
            silenceCuts: plan.silenceCuts,
            removedSeconds: plan.removedSeconds,
            punchIns: plan.punchIns.length,
            audioPolished: plan.audioPolished,
            colorPolished: plan.colorPolished,
          },
          captionStyle,
          captionPolicy: plan.composition?.captionPolicy,
          platform: plan.composition?.platform ?? 'tiktok',
          preflight: plan.composition ? buildLayoutPreflight(plan.composition) : undefined,
          framing,
          durationSeconds: outputMeta.durationSeconds,
          score: clip.score,
          reason: clip.reason,
          startSeconds: clip.startSeconds,
          endSeconds: clip.endSeconds,
          captionCueCount,
          video: { width: outputMeta.width, height: outputMeta.height, codec: outputMeta.videoCodec, audioCodec: outputMeta.audioCodec },
        });
        await this.jobs.save(job);
        jobLog(job.id, 'clip_rendered', {
          clip: index + 1,
          key,
          durationSeconds: outputMeta.durationSeconds,
          captionCueCount,
          magicEdit: {
            silenceCuts: plan.silenceCuts,
            removedSeconds: plan.removedSeconds,
            punchIns: plan.punchIns.length,
            emphasisTerms: plan.emphasisTerms.length,
            captionPolicy: plan.composition?.captionPolicy,
            visualIdentity: captionStyle,
            platform: plan.composition?.platform ?? 'tiktok',
            preflight: plan.composition ? buildLayoutPreflight(plan.composition).status : undefined,
          },
        });
      }
      } finally {
        stopMemoryWatch();
        this.activeRenderControllers.delete(job.id);
        releaseRender();
      }
      job.timings.renderDurationMs = Date.now() - r0;
      job.timings.totalDurationMs = Date.now() - started;
      const completedAt = new Date().toISOString();
      const metrics = emptyProjectMetrics();
      metrics.initialClipsGenerated = job.clips.length;
      metrics.initialOutputDurationSeconds = Number(
        job.clips.reduce((sum, clip) => sum + Number(clip.durationSeconds || 0), 0).toFixed(3),
      );
      metrics.initialProcessingDurationMs = job.timings.totalDurationMs ?? 0;
      await this.storage.putJson(`clients/${job.clientId}/jobs/${job.id}.json`, {
        id: job.id,
        clientId: job.clientId,
        originalFileName: job.originalFileName,
        sourceKey: job.sourceKey,
        sourceDuration: job.sourceDuration,
        createdAt: job.createdAt.toISOString(),
        completedAt,
        processingDurationMs: job.timings.totalDurationMs,
        metrics,
        clips: job.clips,
      });
      this.ensureNotCancelled(job);
      job.transition('COMPLETED');
      await this.jobs.save(job);
      jobLog(job.id, 'job_completed', {
        sourceDuration: job.sourceDuration,
        ...job.timings,
        clipsGenerated: job.clips.length,
        failureStage: null,
        usage: job.usage,
      });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const publicMessage =
        /ffmpeg|exited null|SIGKILL|killed|ENOMEM|out of memory/i.test(rawMessage)
          ? 'No pudimos terminar la edición de este video. El original quedó guardado para que puedas intentarlo de nuevo.'
          : rawMessage.includes('"code"') || rawMessage.length > 500
            ? 'No pudimos completar esta edición. Intenta de nuevo con el mismo video.'
            : rawMessage;
      job.timings.totalDurationMs = Date.now() - started;
      if (job.status === 'CANCELLED') {
        jobLog(job.id, 'job_cancelled', { jobId });
        return;
      }
      job.fail(job.status, publicMessage);
      await this.jobs.save(job);
      jobLog(job.id, 'job_failed', {
        sourceDuration: job.sourceDuration,
        ...job.timings,
        clipsGenerated: job.clips.length,
        failureStage: job.failureStage,
        error: rawMessage,
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
