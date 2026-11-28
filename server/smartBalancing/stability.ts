import type { BalancingConfig } from "../../shared/smartBalancing";
import type { DecisionInput } from "./decisions";
import { rankPaths } from "./paths";

type Observation = { score: number | null; streak: number; at: number };
type Choice = { pathId: number; since: number };

export class RecommendationStability {
  private samples = new Map<string, Observation>();
  private choices = new Map<number, Choice>();

  reset() {
    this.samples.clear();
    this.choices.clear();
  }

  evaluate(inputs: DecisionInput[], policy: BalancingConfig["stability"], now: number) {
    return inputs.map(input => {
      const candidates = input.candidates.map(row => {
        const key = input.ruleId + ":" + row.id;
        const old = this.samples.get(key);
        const score = row.score === null ? null : old?.score == null || row.reasons.length
          ? row.score : old.score * 0.65 + row.score * 0.35;
        const at = row.sampleAt ?? 0;
        const streak = row.reasons.length || at <= 0 ? 0 :
          !old || now - old.at >= 45_000 ? 1 : old.streak + Number(at > old.at);
        const smoothed = at === old?.at && score !== null ? old.score ?? score : score;
        this.samples.set(key, { score: smoothed, streak: Math.min(6, streak), at });
        return {
          ...row, score: smoothed === null ? null : Math.round(smoothed),
          reasons: !row.reasons.length && streak < policy.observations ? ["awaiting-consecutive-samples"] : row.reasons,
        };
      });
      const previous = this.choices.get(input.ruleId);
      const retained = candidates.find(row => row.id === previous?.pathId && !row.reasons.length);
      const best = rankPaths(candidates).find(row => !row.reasons.length && row.score !== null);
      const comparable = retained && best?.priority === retained.priority && best.backup === retained.backup;
      const since = previous?.since ?? 0;
      const preferContinuity = comparable && (now - since < policy.cooldownSeconds * 1000 ||
        (best.score ?? 0) - (retained.score ?? 0) < policy.hysteresis);
      return { ...input, candidates, preferred: preferContinuity ? retained.id : null };
    });
  }

  record(results: { ruleId: number; proposed: number | null }[], now: number) {
    for (const { ruleId, proposed } of results) {
      if (proposed === null) this.choices.delete(ruleId);
      else if (this.choices.get(ruleId)?.pathId !== proposed) this.choices.set(ruleId, { pathId: proposed, since: now });
    }
  }
}
