import { resolve } from "node:path";

export interface EmbeddingModel {
  id: string;
  embed(texts: string[], purpose: "document" | "query"): Promise<number[][]>;
}

export function unitVector(values: number[]) {
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm === 0) throw new Error("Embedding 模型返回了无效向量。");
  return values.map((value) => value / norm);
}

export function encodeVector(values: number[]) {
  const result = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => result.writeFloatLE(value, index * 4));
  return result;
}

export function dotProduct(query: number[], embedding: Uint8Array) {
  if (embedding.byteLength !== query.length * 4) throw new Error("向量维度不一致。");
  const data = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
  return query.reduce((total, value, index) => total + value * data.readFloatLE(index * 4), 0);
}

const modelName = "Xenova/bge-small-zh-v1.5";
const revision = "75c43b0";

async function loadExtractor() {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.cacheDir = resolve("data", "embedding-cache");
  return pipeline("feature-extraction", modelName, { device: "cpu", dtype: "q8", revision });
}

let extractor: ReturnType<typeof loadExtractor> | undefined;

export const localEmbedding: EmbeddingModel = {
  id: modelName + "@" + revision + "/q8/cls",
  async embed(texts, purpose) {
    const run = await (extractor ??= loadExtractor().catch((error: unknown) => {
      extractor = undefined;
      throw error;
    }));
    const inputs =
      purpose === "query"
        ? texts.map((text) => "为这个句子生成表示以用于检索相关文章：" + text)
        : texts;
    const tensor = await run(inputs, { pooling: "cls", normalize: true });
    return tensor.tolist() as number[][];
  },
};
