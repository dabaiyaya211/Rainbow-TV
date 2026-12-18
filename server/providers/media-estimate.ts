import { z } from 'zod';
import {
  buildOpenDesignImagePayload, buildOpenDesignVideoPayload,
  fetchExactMediaUsd, getOpenDesignBearer,
  listOpenDesignModelsWithWarnings, type GetAccountStatusOptions,
} from './opendesign.ts';

const estimateSpec = z.strictObject({
  model: z.string().startsWith('opendesign:').max(256),
  resolution: z.string().trim().min(1).max(32),
  aspectRatio: z.string().min(1).max(32).optional(),
  duration: z.number().int().positive().optional(),
  generateAudio: z.boolean().optional(),
});

export async function estimateTextToMediaUsd(body: unknown, scope: string | undefined, options: GetAccountStatusOptions) {
  const parsed = estimateSpec.safeParse(body);
  if (!scope || !parsed.success) return;
  const auth = await getOpenDesignBearer(options, scope);
  if (!auth?.workspaceId) return;
  const { model, resolution, aspectRatio, duration, generateAudio } = parsed.data;
  const modality = duration === undefined ? 'image' : 'video';
  const { models, warnings } = await listOpenDesignModelsWithWarnings(false, modality, options);
  const descriptor = models.find(entry => entry.id === model);
  if (warnings.length || !descriptor || descriptor.available === false) return;
  const modelId = model.slice('opendesign:'.length);
  const input = { modelId, resolution, aspectRatio, prompt: '' };
  const spec = { model: modelId, operation: 'generations', input_images: 0, has_video_input: false };
  const requested = resolution.toLowerCase();
  if (duration !== undefined) {
    const payload = buildOpenDesignVideoPayload({ ...input, duration, generateAudio }, descriptor);
    const actual = payload.resolution?.trim();
    if (payload.duration !== duration || !actual || actual.toLowerCase() !== requested) return;
    return fetchExactMediaUsd(auth, {
      ...spec, resolution: actual, duration, ratio: payload.ratio,
      ...(payload.generate_audio === undefined ? {} : { audio: payload.generate_audio ? 'on' : 'off' }),
    }, scope);
  }
  const payload = buildOpenDesignImagePayload(input, descriptor);
  const size = (payload.output?.resolution ?? payload.size)?.trim();
  if (!size || size.toLowerCase() !== requested) return;
  return fetchExactMediaUsd(auth, { ...spec, resolution: size, size, ratio: payload.output?.aspect_ratio }, scope);
}
