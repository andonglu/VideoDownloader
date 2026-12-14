/**
 * 并发设置项（阶段 1，FE-4 / C-C / C-G）。
 *
 * 未设置时显示档位上限并标注「默认（随档位）」，不写存储；
 * 显式设置后只夹紧展示，不改写存储；「恢复默认」由调用方删除该键。
 */
import {
  TIER_VOD_CONCURRENCY,
  clampVodConcurrency,
  tierLabel,
} from "../services/license";
import type { LicenseTier } from "../types/license";
import { t } from "../services/uiI18n";

export interface VodConcurrencySettingProps {
  tier: LicenseTier;
  /** 存储里的原始值；`undefined` 表示用户从未显式设置。 */
  stored?: number;
  onChange: (value: number) => void;
  onReset: () => void;
}

export function VodConcurrencySetting({
  tier,
  stored,
  onChange,
  onReset,
}: VodConcurrencySettingProps) {
  const cap = TIER_VOD_CONCURRENCY[tier] ?? TIER_VOD_CONCURRENCY.free;
  const effective = clampVodConcurrency(stored, tier);
  const hasStored = typeof stored === "number" && Number.isFinite(stored);
  const clamped = hasStored && Math.floor(stored) !== effective;
  const options = Array.from({ length: cap }, (_, index) => index + 1);

  return (
    <div className="settings-row concurrency-setting" data-vod-concurrency>
      <div className="concurrency-head">
        <span title={t("同时进行的点播下载数；直播录制单独占直播池，上限固定 2。", "Concurrent VOD downloads. Live recording uses its own pool capped at 2.")}>
          {t("并发下载任务数", "Concurrent downloads")}
        </span>
        <div className="concurrency-controls">
          <select
            aria-label={t("并发下载任务数", "Concurrent downloads")}
            value={String(effective)}
            onChange={(event) => onChange(Number(event.currentTarget.value))}
          >
            {options.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          {hasStored ? (
            <button type="button" onClick={onReset}>
              {t("恢复默认", "Reset to default")}
            </button>
          ) : (
            <span className="concurrency-default">{t("默认（随档位）", "Default (follows tier)")}</span>
          )}
        </div>
      </div>
      {clamped && (
        <p className="license-hint">
          {t("所选并发超过当前档位上限，已按 ")}
          {cap}
          {t(" 生效；存储保留你的选择，升级后自动恢复。")}
        </p>
      )}
      <p className="concurrency-hint">
        {t("当前档位：")}
        {tierLabel(tier)}
        {t("，上限 ")}
        {cap}
        {t(" 个点播任务；直播池固定 2。")}
      </p>
    </div>
  );
}
