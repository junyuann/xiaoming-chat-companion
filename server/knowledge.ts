import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.ts";
import { dotProduct, encodeVector, unitVector, type EmbeddingModel } from "./embedding.ts";

type Passage = { text: string; heading: string; startLine: number; endLine: number };
export type KnowledgeHit = Passage & { source: string; score: number };

const chunkLength = 320;
const topK = 4;
const minimumScore = 0.6;

function splitDocument(text: string): Passage[] {
  const chunks: Passage[] = [];
  let heading = "";
  let pending = "";
  let firstLine = 0;
  let lastLine = 0;

  function flush() {
    const text = pending.trim();
    if (text) chunks.push({ text, heading, startLine: firstLine, endLine: lastLine });
    pending = "";
  }

  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    const line = raw.trim();
    const mdHeading = /^#{1,6}\s+(.+)$/u.exec(line);
    if (!line || mdHeading) {
      flush();
      if (mdHeading) heading = mdHeading[1];
      continue;
    }

    const chars = Array.from(line);
    for (let start = 0; start < chars.length; start += chunkLength) {
      const part = chars.slice(start, start + chunkLength).join("");
      if (pending && pending.length + part.length + 1 > chunkLength) flush();
      if (!pending) firstLine = index + 1;
      pending = pending ? pending + "\n" + part : part;
      lastLine = index + 1;
    }
  }
  flush();
  return chunks;
}

type KnowledgeRow = {
  source: string;
  text: string;
  heading: string;
  start_line: number;
  end_line: number;
  embedding: Uint8Array;
};

export function createKnowledgeBase(database: DatabaseSync, embedding: EmbeddingModel) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_documents (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      model_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS knowledge_chunks (
      document_id INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      heading TEXT NOT NULL,
      text TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      PRIMARY KEY (document_id, ordinal)
    ) STRICT;
  `);

  const findDocument = database.prepare(
    "SELECT id, content_hash, model_id FROM knowledge_documents WHERE path = ?",
  );
  const selectCandidates = database.prepare(`
    SELECT d.source, c.text, c.heading, c.start_line, c.end_line, c.embedding
    FROM knowledge_chunks AS c JOIN knowledge_documents AS d ON c.document_id = d.id
    WHERE d.model_id = ? ORDER BY d.id, c.ordinal
  `);
  const indexDocument = database.prepare(`
    INSERT INTO knowledge_documents (path, source, content_hash, model_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET source = excluded.source,
      content_hash = excluded.content_hash, model_id = excluded.model_id
    RETURNING id
  `);
  const removeChunks = database.prepare("DELETE FROM knowledge_chunks WHERE document_id = ?");
  const addChunk = database.prepare(`
    INSERT INTO knowledge_chunks (document_id, ordinal, heading, text, start_line, end_line, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  return {
    async importDocument(path: string, text: string) {
      const passages = splitDocument(text);
      if (!passages.length) throw new Error("没有可导入的文档正文。");
      const source = basename(path);
      const contentHash = createHash("sha256").update(text).digest("hex");
      const existing = findDocument.get(path);
      if (existing?.content_hash === contentHash && existing.model_id === embedding.id) {
        return { source, chunks: passages.length, changed: false };
      }

      const vectors: Buffer[] = [];
      for (let index = 0; index < passages.length; index += 8) {
        const batch = passages.slice(index, index + 8);
        const input = batch.map(({ heading, text }) => (heading ? heading + "\n" + text : text));
        const result = await embedding.embed(input, "document");
        if (result.length !== batch.length) throw new Error("Embedding 模型返回的向量数量不匹配。");
        vectors.push(...result.map((vector) => encodeVector(unitVector(vector))));
      }

      transaction(database, () => {
        const id = indexDocument.get(path, source, contentHash, embedding.id)!.id as number;
        removeChunks.run(id);
        passages.forEach(({ heading, text, startLine, endLine }, index) => {
          addChunk.run(id, index, heading, text, startLine, endLine, vectors[index]);
        });
      });
      return { source, chunks: passages.length, changed: true };
    },

    async search(query: string): Promise<KnowledgeHit[]> {
      const input = Array.from(query.trim()).slice(0, 360).join("");
      if (
        !input ||
        !database
          .prepare(`
          SELECT 1 FROM knowledge_documents AS d JOIN knowledge_chunks AS c ON c.document_id = d.id
          WHERE d.model_id = ? LIMIT 1
        `)
          .get(embedding.id)
      )
        return [];

      const [vector] = await embedding.embed([input], "query");
      if (!vector) throw new Error("Embedding 模型未返回查询向量。");
      const normalized = unitVector(vector);
      const hits: KnowledgeHit[] = [];
      for (const row of selectCandidates.iterate(embedding.id) as Iterable<KnowledgeRow>) {
        const score = dotProduct(normalized, row.embedding);
        if (score >= minimumScore) {
          hits.push({
            source: row.source,
            heading: row.heading,
            text: row.text,
            startLine: row.start_line,
            endLine: row.end_line,
            score,
          });
        }
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, topK);
    },
  };
}

export type SearchKnowledge = ReturnType<typeof createKnowledgeBase>["search"];
