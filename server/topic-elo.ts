import { applyCenteredElo, type Dimension } from '../src/model.ts';

/**
 * Default topic axes for a fresh/migrated local knowledge base.
 * Each axis is a topic; its coordinate is a zero-centered ELO rating:
 *   > 0 = 关注 / aligned attention, 0 = 正交（中心）, < 0 = 反向关注 / opposing attention.
 */
export const DEFAULT_TOPIC_DIMENSIONS: Dimension[] = [
  {
    id: 'topic-livestream',
    name: '直播',
    color: '#8fa9c9',
    owner: 'manual',
    topic: 'livestream 直播',
  },
  {
    id: 'topic-geopolitics',
    name: '地缘政治',
    color: '#c6a37f',
    owner: 'manual',
    topic: 'geopolitics 地缘政治',
  },
  {
    id: 'topic-paper',
    name: '论文',
    color: '#95b29c',
    owner: 'manual',
    topic: 'paper 论文',
  },
];

const MAX_TOPIC_TERMS = 12;
const MAX_SEED_VOTES = 12;

/** Split a free-form topic into lowercase search terms ("livestream 直播" -> ["livestream","直播"]). */
export function tokenizeTopic(topic: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of topic.toLowerCase().split(/[\s,，、/|;；]+/u)) {
    const term = raw.trim();
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
    if (out.length >= MAX_TOPIC_TERMS) break;
  }
  return out;
}

/**
 * Lightweight initial evidence for "关注": matching tags weigh 3, matching title/path/summary
 * weigh 2. No evidence means orthogonal (0). "反向关注" is intentionally never guessed from
 * keywords; it is expressed by an explicit oppose vote.
 */
export function topicEvidence(
  terms: string[],
  card: { title: string; path: string; summary: string },
  tags: string[] = [],
): number {
  if (terms.length === 0) return 0;
  const loweredTags = tags.map((tag) => tag.toLowerCase());
  const haystack = `${card.title}\n${card.summary}\n${card.path}`.toLowerCase();
  let evidence = 0;
  for (const term of terms) {
    if (loweredTags.some((tag) => tag === term || tag.includes(term))) {
      evidence += 3;
    } else if (haystack.includes(term)) {
      evidence += 2;
    }
  }
  return evidence;
}

/** Convert initial evidence into a zero-centered ELO rating using repeated support updates. */
export function seedRatingFromEvidence(evidence: number): number {
  const votes = Math.min(MAX_SEED_VOTES, Math.max(0, Math.floor(evidence)));
  let rating = 0;
  for (let i = 0; i < votes; i += 1) {
    rating = applyCenteredElo(rating, 'support');
  }
  return rating;
}