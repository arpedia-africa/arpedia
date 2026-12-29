import { ActivityIndicator, View } from 'react-native';
import {
  TIER_ENOUGH,
  TIER_FOR,
  TIER_READS,
  ledgerDay,
  naira,
  planFromServer,
  planSaving,
  splitPlanCode,
  type Plan,
  type PlanPeriod,
  type PlanTier,
} from '@arpedia/core';
import {
  Btn,
  Callout,
  Hero,
  Icon,
  IconButton,
  KeyValue,
  Link,
  Pill,
  Press,
  Skeleton,
  Text,
  useTheme,
  type PillTone,
} from '@arpedia/ui';
import { Badge, Dot, PeriodSwitch, Ring } from '../01/PaywallViews';
import { HeroSub } from '../01/parts';
import {
  everyLabel,
  n,
  periodWord,
  planPerMonth,
  planPrice,
  type PlanJson,
  type SubscriptionJson,
} from './data';
import { Benefits, Legal, OfflineNote } from './parts';
import { storeText } from './storeCopy';

// s-plans, s-checkout and s-plan-cancel (`node tools/screen.mjs s-plans s-checkout s-plan-cancel --css`).
// `.sub-hero .hero__body`: padding-bottom 44.

// ─── s-plans ────────────────────────────────────────────────────────────────
const STATUS: Record<string, { label: string; tone: PillTone }> = {
  active: { label: 'Active', tone: 'night' },
  grace: { label: 'Payment issue', tone: 'warn' },
  billing_retry: { label: 'Payment issue', tone: 'warn' },
  paused: { label: 'Paused', tone: 'night' },
  cancelled: { label: 'Cancelled', tone: 'night' },
  expired: { label: 'Expired', tone: 'grey' },
  refunded: { label: 'Refunded', tone: 'grey' },
};

/** The second pill: when it renews, resumes or ends. */
function dateLine(sub: SubscriptionJson) {
  switch (sub.status) {
    case 'active':
    case 'grace':
    case 'billing_retry':
      return `Renews ${ledgerDay(sub.period_end)} · ${naira(sub.price_kobo)}`;
    case 'paused':
      return sub.pause_until ? `Resumes ${ledgerDay(sub.pause_until)}` : 'Paused';
    case 'cancelled':
      return `Ends ${ledgerDay(sub.period_end)}`;
    default:
      return null;
  }
}

export function PlanHero({
  sub,
  loading,
  onBack,
}: {
  sub: SubscriptionJson | null;
  loading: boolean;
  onBack: () => void;
}) {
  const { c, s } = useTheme();
  const line = sub ? dateLine(sub) : null;
  const status = sub ? STATUS[sub.status] : null;
  return (
    <Hero
      barBack
      bar={
        <>
          <IconButton icon="back" label="Back" onPress={onBack} color={c.onOrg} />
          <View style={{ flex: 1 }} />
        </>
      }
      title={sub || loading ? 'Your plan' : 'Choose a plan'}
      sub={
        sub
          ? `${sub.plan.name} · ${n(sub.plan.total_credits)} credits every month${sub.plan.months > 1 ? `, billed ${everyLabel(sub.plan.months)}` : ''}`
          : loading
            ? ''
            : storeText('Credits every month. Cancel anytime in Google Play.')
      }
      bodyStyle={{ paddingBottom: s(44) }}
    >
      {loading ? (
        <Skeleton width={s(200)} height={26} radius={999} />
      ) : status ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: s(8) }}>
          <Pill tone={status.tone} label={status.label} />
          {line ? <Pill label={line} /> : null}
        </View>
      ) : null}
    </Hero>
  );
}

/** The plan's words on its card: credits, what they read in a month, who it suits. */
const cardLines = (p: Plan) => [
  `${n(p.credits)} credits every month`,
  ...(p.tier ? [TIER_READS[p.tier].long, TIER_FOR[p.tier]] : []),
];

/** The store's price is the one in our plans table (or there is no store price). */
const asListed = (p: PlanJson) => !p.price_text || p.price_text === naira(p.price_play_kobo);

/** `.plan-card`: radius 18, padding 18 16 16; selected = 2.5 main-colour ring on tint 2. */
function PlanCard({
  json,
  monthly,
  current,
  on,
  onPress,
}: {
  json: PlanJson;
  /** The same plan bought monthly, for what paying ahead saves. */
  monthly: PlanJson | undefined;
  current: boolean;
  on: boolean;
  onPress: () => void;
}) {
  const { c, s } = useTheme();
  const plan = planFromServer(json);
  // The saving is worked out from our own prices, so it shows only when the store charges the same.
  const saving = asListed(json) && monthly && asListed(monthly) ? planSaving(json, monthly) : null;
  const save = saving ? `Save ${naira(saving.kobo)} · ${saving.pct}% off` : null;
  const badge = current ? 'Your plan' : plan.badge;
  const lines = cardLines(plan);
  return (
    <Press
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected: on }}
      accessibilityLabel={[
        plan.name,
        badge,
        `${planPrice(json)} a ${periodWord(json.months)}`,
        json.months > 1 ? `${planPerMonth(json)} a month` : null,
        save,
        ...lines,
      ]
        .filter(Boolean)
        .join(', ')}
      style={{
        borderRadius: s(18),
        paddingTop: s(18),
        paddingHorizontal: s(16),
        paddingBottom: s(16),
        alignItems: 'flex-start',
        gap: s(4),
        backgroundColor: on ? c.orgTint2 : c.white,
      }}
    >
      <Ring width={s(on ? 2.5 : 1.5)} color={on ? c.org : c.line} radius={s(18)} />
      {badge ? <Badge label={badge} /> : null}
      <Dot on={on} style={{ position: 'absolute', top: s(16), right: s(14) }} />
      <Text size={15} weight={700} color="ink2" oneLine style={{ paddingRight: s(28) }}>
        {plan.name}
      </Text>
      <Text
        family="display"
        weight={800}
        size={32}
        oneLine
        style={{ letterSpacing: s(32) * -0.02, lineHeight: s(32) * 1.05 }}
      >
        {planPrice(json)}
        <Text family="ui" size={14} weight={600} color="ink2" style={{ letterSpacing: 0 }}>
          {` /${periodWord(json.months)}`}
        </Text>
      </Text>
      {json.months > 1 ? (
        <Text size={13.5} color="ink2" oneLine>
          {`${planPerMonth(json)} a month`}
        </Text>
      ) : null}
      {save ? (
        <View style={{ marginTop: s(4) }}>
          <Pill tone="ok" label={save} />
        </View>
      ) : null}
      <View style={{ marginTop: s(12), alignSelf: 'stretch' }}>
        <Benefits items={lines} gap={8} />
      </View>
    </Press>
  );
}

/** The billing switch and one card per plan (`.plan-cards`): prices as the store charges them. */
export function PlanOptions({
  plans,
  currentCode,
  selected,
  onSelect,
}: {
  plans: PlanJson[] | null;
  currentCode: string | null;
  selected: string;
  onSelect: (code: string) => void;
}) {
  const { s } = useTheme();
  const { tier, period } = splitPlanCode(selected);
  const find = (t: PlanTier | null, p: PlanPeriod) => plans?.find((x) => x.code === `${t}_${p}`);
  const shown = plans?.filter((p) => splitPlanCode(p.code).period === period) ?? null;
  // The switch keeps the plan and changes how it is billed.
  const pickPeriod = (p: PlanPeriod) => {
    const next = find(tier, p) ?? plans?.find((x) => splitPlanCode(x.code).period === p);
    if (next) onSelect(next.code);
  };
  return (
    <>
      <PeriodSwitch flush value={period} onChange={pickPeriod} />
      <View accessibilityRole="radiogroup" style={{ gap: s(20), marginTop: s(6) }}>
        {shown
          ? shown.map((p) => (
              <PlanCard
                key={p.code}
                json={p}
                monthly={find(splitPlanCode(p.code).tier, 'monthly')}
                current={p.code === currentCode}
                on={p.code === selected}
                onPress={() => onSelect(p.code)}
              />
            ))
          : [0, 1, 2, 3].map((i) => <Skeleton key={i} height={220} radius={18} />)}
      </View>
    </>
  );
}

export const PLAN_BENEFITS = [
  'Unused credits roll over for one more month',
  'Unlock whole books or pay as you read',
  'First 10% of every book free',
  'Offline reading, book rooms and clubs',
  'Message authors with credits; cancel anytime',
];

export function PlanBody({
  sub,
  plans,
  selected,
  onSelect,
}: {
  sub: SubscriptionJson | null;
  plans: PlanJson[] | null;
  selected: string;
  onSelect: (code: string) => void;
}) {
  const { s } = useTheme();
  const grace = sub && (sub.status === 'grace' || sub.status === 'billing_retry');
  const differs = !!sub && sub.plan.code !== selected;
  return (
    <>
      {grace ? (
        <Callout tone="warn">
          {sub.store === 'web'
            ? 'Update your payment method on your Arpedia web account.'
            : storeText('Update your payment method in Google Play')}
        </Callout>
      ) : null}
      {sub?.pending_plan ? (
        <Callout tone="info">{`Switching to ${sub.pending_plan.name} when this period ends on ${ledgerDay(sub.period_end)}.`}</Callout>
      ) : null}
      <PlanOptions
        plans={plans}
        currentCode={sub && sub.status !== 'expired' && sub.status !== 'refunded' ? sub.plan.code : null}
        selected={selected}
        onSelect={onSelect}
      />
      <Text family="display" weight={800} size={16} style={{ marginTop: s(6) }}>
        Every plan includes
      </Text>
      <Benefits items={PLAN_BENEFITS} />
      <Callout tone="info">Books you unlock stay in your library for good, even if you cancel.</Callout>
      <Legal>
        {`Renews automatically at the end of each period. Cancel anytime in ${sub?.store === 'web' ? 'your web account' : storeText('Google Play')}; your library, history and progress stay.${differs ? ' A switch takes effect at your next renewal, and this period’s credits stay as they are.' : ''}`}
      </Legal>
    </>
  );
}

// ─── s-checkout ─────────────────────────────────────────────────────────────
export function CheckoutHero({ plan, onBack }: { plan: PlanJson | null; onBack: () => void }) {
  const { c, s } = useTheme();
  return (
    <Hero
      barBack
      bar={
        <>
          <IconButton icon="back" label="Back" onPress={onBack} color={c.onOrg} />
          <Text size={14} weight={700} color="onOrg" oneLine>
            Secure checkout
          </Text>
          <View style={{ flex: 1 }} />
          <View style={{ width: s(44), alignItems: 'center' }}>
            <Icon name="lock" color={c.onOrg} />
          </View>
        </>
      }
      bodyStyle={{ paddingBottom: s(44) }}
    >
      {plan ? (
        <Text
          family="display"
          weight={800}
          size={44}
          color="onOrg"
          oneLine
          style={{ letterSpacing: s(44) * -0.03, lineHeight: s(44) }}
        >
          {`Pay ${planPrice(plan)}`}
        </Text>
      ) : (
        <Skeleton width={s(180)} height={44} radius={10} />
      )}
      {plan ? (
        <HeroSub>{`Arpedia ${plan.name} · ${everyLabel(plan.months)}`}</HeroSub>
      ) : (
        <Skeleton width="60%" height={14} />
      )}
    </Hero>
  );
}

export function CheckoutSummary({ plan }: { plan: PlanJson | null }) {
  if (!plan) return <Skeleton height={140} radius={14} />;
  const { tier } = splitPlanCode(plan.code);
  return (
    <KeyValue
      rows={[
        { k: 'Credits every month', v: n(plan.total_credits) },
        ...(tier ? [{ k: 'Enough for', v: TIER_ENOUGH[tier] }] : []),
        { k: 'Today', v: planPrice(plan), total: true },
      ]}
    />
  );
}

export function CheckoutBody({
  plan,
  busy,
  restoring,
  offline,
  unavailable,
  error,
  onSubscribe,
  onRestore,
  onRetry,
}: {
  plan: PlanJson | null;
  busy: boolean;
  restoring: boolean;
  offline: boolean;
  /** Google Play isn't usable on this phone. */
  unavailable: boolean;
  error: string | null;
  onSubscribe: () => void;
  onRestore: () => void;
  onRetry: () => void;
}) {
  const { s } = useTheme();
  return (
    <>
      <CheckoutSummary plan={plan} />
      {unavailable ? (
        <>
          <Callout tone="warn">{storeText('Google Play is not responding. Try again')}</Callout>
          <Btn label="Try again" variant="s" block onPress={onRetry} />
        </>
      ) : null}
      <Btn
        label={storeText('Subscribe with Google Play')}
        icon="arrow"
        block
        loading={busy}
        disabled={!plan || offline || unavailable || restoring}
        onPress={onSubscribe}
      />
      {offline ? <OfflineNote /> : null}
      {error ? (
        <Text size={12} weight={500} color="err" center accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      {/* 44 touch target without the extra height: the prototype's link line is ~22 tall. */}
      <View
        style={{ alignItems: 'center', minHeight: s(44), justifyContent: 'center', marginVertical: -s(11) }}
      >
        {restoring ? (
          <ActivityIndicator accessibilityLabel="Restoring purchases" />
        ) : (
          <Link label="Restore purchases" onPress={offline || busy ? undefined : onRestore} />
        )}
      </View>
      <Legal>
        {storeText(
          'One charge through Google Play, no other payment method. Reading access starts as soon as the store confirms the purchase, and renews until you cancel in your Google Play account.',
        )}
      </Legal>
    </>
  );
}

/** After the store confirms: "Setting up your plan", then the late note (rule 6). */
export function SettingUp({ late, onDone }: { late: boolean; onDone: () => void }) {
  const { c, s } = useTheme();
  return (
    <View style={{ alignItems: 'center', gap: s(12), paddingVertical: s(24) }}>
      <Text size={16} weight={700} center accessibilityLiveRegion="polite">
        {late ? 'Your purchase went through. Credits will appear shortly' : 'Setting up your plan'}
      </Text>
      {late ? (
        <>
          <Text size={13.5} color="ink2" center>
            You won’t be charged again. We’ll add your credits as soon as the store confirms.
          </Text>
          <Btn label="Done" block onPress={onDone} />
        </>
      ) : (
        <ActivityIndicator color={c.org} accessibilityLabel="Loading" />
      )}
    </View>
  );
}

// ─── s-plan-cancel ──────────────────────────────────────────────────────────
export function CancelHero({ title, sub, onBack }: { title: string; sub: string; onBack: () => void }) {
  const { c, s } = useTheme();
  return (
    <Hero
      barBack
      bar={
        <>
          <IconButton icon="back" label="Back" onPress={onBack} color={c.onOrg} />
          <View style={{ flex: 1 }} />
        </>
      }
      title={title}
      sub={sub}
      bodyStyle={{ paddingBottom: s(44) }}
    />
  );
}

/** "If you cancel": what is kept and lost, in plain words (rule 19). */
export function CancelSummary({
  plan,
  rollover,
  topup,
  until,
}: {
  plan: number;
  rollover: number;
  topup: number;
  until: string;
}) {
  const rows = [
    { k: 'If you cancel, you keep', v: `${n(plan)} credits until ${until}` },
    {
      k: 'If you cancel, you lose',
      v: rollover > 0 ? `${n(rollover)} rolled-over credits` : 'No rolled-over credits',
    },
    ...(topup > 0 ? [{ k: 'Top-up credits', v: `${n(topup)} stay yours` }] : []),
    { k: 'Books you unlocked', v: 'Stay yours', total: true },
  ];
  return <KeyValue rows={rows} />;
}
