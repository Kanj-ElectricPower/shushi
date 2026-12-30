import type { BusinessDayShift } from './holidays';

export type AccountType = 'bank' | 'ic' | 'qr' | 'card' | 'nisa' | 'bond' | 'cash';

/** 国債の種類(固定3年・固定5年・変動10年・その他) */
export type BondType = 'fixed3' | 'fixed5' | 'var10' | 'other';

export interface Account {
  id: string;
  name: string;
  type: AccountType;
  /** 記録開始時点の残高。カードは未払い額をマイナスで持つ。現金は使わない。 */
  openingBalance: number;
  order: number;
  archived?: boolean;
  /** カードのみ: 締め日(1-31、31は月末) */
  closingDay?: number;
  /** カードのみ: 引落日(1-31、31は月末) */
  paymentDay?: number;
  /** カードのみ: 締め月から何か月後に引き落とすか(翌月=1) */
  paymentMonthOffset?: number;
  /** カードのみ: 引落日が土日祝・年末年始のときにずらす方向(未設定は翌営業日) */
  paymentShift?: BusinessDayShift;
  /**
   * カードのみ: 記録開始時点でまだ引き落とされていない利用額を、約定の引落日ごとに持つ。
   * 合計は openingBalance(のマイナス)と一致させる。収支には入らず、未払い額と引落予定額にだけ反映する。
   */
  openingDue?: OpeningDue[];
  /** カードのみ: 引落口座 */
  paymentAccountId?: string;
  /** カードのみ: スキップした引落予定(約定日または実際の引落日) */
  skipped?: string[];
  /** 記録漏れチェック: 貼り付けた明細の支払元がこの名前なら、この口座の明細として扱う(例: Suica) */
  statementLabel?: string;
  /** 記録漏れチェック: 「無視」にした明細(日付|残高への影響|同じ日・同じ金額の何件目か) */
  statementIgnored?: string[];
  /** 記録漏れチェック: この金額以下の利用を記録するときのカテゴリの初期値(コンビニなどの少額の支払い) */
  statementSmallUse?: { maxAmount: number; categoryId: string };
}

export interface OpeningDue {
  /** 約定の引落日(YYYY-MM-DD) */
  dueDate: string;
  amount: number;
}

export type TxKind = 'expense' | 'income' | 'transfer' | 'adjustment';

export interface Tx {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  kind: TxKind;
  /** 支出・収入・振替は正の値。調整(不明金)は符号付きで口座残高に加算する。 */
  amount: number;
  /** 支出: 支払元 / 収入: 入金先 / 振替: 移動元 / 調整: 対象口座 */
  accountId: string;
  /** 振替: 移動先 */
  toAccountId?: string;
  /**
   * 振替(NISA積立): 積立額(amount)のうちポイントで払った額。移動先には amount 全額が入り、
   * 移動元からは amount − points だけが出ていく。全額ポイントなら移動元はなし(accountId は空文字)。
   */
  points?: number;
  categoryId?: string;
  tagId?: string;
  incomeSourceId?: string;
  /** 収入: 額面 */
  gross?: number;
  /** 収入: 源泉徴収額 */
  withholding?: number;
  /**
   * 記録開始前に払った・受け取った記録。口座残高(開始残高に含まれている)は動かさない。
   * 収入: 月の収支には入れず、年間の所得(年収の壁)の集計にだけ数える。accountId は空文字。
   * 支出: 計上日(なければ日付)の月の収支に数える。ホテル・切符など開始前に予約した支出用。
   */
  beforeStart?: boolean;
  /**
   * 支出: 計上日(使用日、YYYY-MM-DD)。ホテル・切符など購入日と使う日が違うときだけ持つ。
   * 月の収支・内訳はこの日で数え、口座残高・カードの締めと引落は date(購入日)のまま。
   */
  useDate?: string;
  /**
   * 支出: 返金(キャンセルなど)の記録なら、元の支出の id。amount は正の値で、
   * 口座(カードなら未払い額)には戻り、月の収支では元の支出のカテゴリ・タグから差し引く。
   */
  refundOf?: string;
  /** 支出: 立替(後日精算される) */
  reimbursable?: boolean;
  /** 立替支出: 精算した収入の id */
  settledByTxId?: string;
  recurringId?: string;
  /** 定期予定のどの回を確定した記録か(投信のカード積立は「M月分」を YYYY-MM-01 で持つ) */
  recurringDate?: string;
  /** 投信のカード積立: 実際の約定日(空なら予定日) */
  tradeDate?: string;
  /** 投信のカード積立: 実際の受渡日(空なら予定日) */
  settleDate?: string;
  /** 振替(国債購入): 国債の種類(固定3年・固定5年・変動10年・その他) */
  bondType?: BondType;
  /** 振替(国債購入): 購入時の年利率(%) */
  bondRate?: number;
  /** 振替(国債購入): 満期日(YYYY-MM-DD) */
  bondMaturityDate?: string;
  memo?: string;
  createdAt: number;
}

export interface Category {
  id: string;
  name: string;
  order: number;
}

export interface Tag {
  id: string;
  name: string;
  order: number;
}

/** salary=給与 / misc=雑所得 / family=親からの支給 / reimbursement=立替精算 / other=対象外 */
export type IncomeType = 'salary' | 'misc' | 'family' | 'reimbursement' | 'other';

export interface IncomeSource {
  id: string;
  name: string;
  incomeType: IncomeType;
  hasWithholding: boolean;
  order: number;
}

export interface TxTemplate {
  kind: 'expense' | 'income' | 'transfer';
  amount?: number;
  accountId?: string;
  toAccountId?: string;
  /** 振替(NISA積立): 毎回同じだけ使うポイント */
  points?: number;
  categoryId?: string;
  tagId?: string;
  incomeSourceId?: string;
  memo?: string;
}

/** invest=投信のカード積立(各回の日を営業日で数える) */
export type Freq = 'monthly' | 'weekly' | 'yearly' | 'invest';

/**
 * 投信のカード積立の日程の決め方。「M月分」は指定日が M月にある回。
 * 申込締切・ポイント減算日・カード利用日は、前月の起点日が休業日でも起点日から営業日で数える。
 */
export interface InvestRule {
  /** 起点日: (M-1)月のこの日(1-31、31は月末) */
  baseDay: number;
  /** 申込締切: 起点日の何営業日前 */
  deadlineBefore: number;
  /** ポイント減算日: 起点日の何営業日前 */
  pointsBefore: number;
  /** カード利用日: 起点日の何営業日前。この日に記録する */
  chargeBefore: number;
  /** 指定日: M月のこの日(休業日なら翌営業日) */
  orderDay: number;
  /** 約定日: 指定日の何営業日後(予定) */
  tradeAfter: number;
  /** 受渡日: 約定日の何営業日後(予定) */
  settleAfter: number;
}

export interface Recurring {
  id: string;
  name: string;
  freq: Freq;
  /** monthly/yearly: 日(1-31、31は月末) / weekly: 曜日(0=日) / invest: 使わない(指定日) */
  day: number;
  /** yearly: 月(1-12) */
  month?: number;
  /** invest: 日程の決め方 */
  invest?: InvestRule;
  /** この日以降の予定だけを出す(invest はカード利用日で比べる) */
  startDate: string;
  active: boolean;
  template: TxTemplate;
  skipped: string[];
  order: number;
}

export interface QuickButton {
  id: string;
  label: string;
  template: TxTemplate;
  order: number;
}

/** salary=給与の額面合計と比べる / taxable=給与と雑所得の合計と比べる */
export type WallBasis = 'salary' | 'taxable';

/** 年収の壁(自分で登録する目安の金額) */
export interface IncomeWall {
  id: string;
  name: string;
  amount: number;
  basis: WallBasis;
  order: number;
}

export const WALL_BASIS_LABEL: Record<WallBasis, string> = {
  salary: '給与の額面合計',
  taxable: '給与＋雑所得の合計',
};

export interface AppData {
  accounts: Account[];
  transactions: Tx[];
  categories: Category[];
  tags: Tag[];
  incomeSources: IncomeSource[];
  recurrings: Recurring[];
  quickButtons: QuickButton[];
  incomeWalls: IncomeWall[];
}

export const ACCOUNT_TYPE_LABEL: Record<AccountType, string> = {
  bank: '銀行口座',
  ic: '交通系IC',
  qr: 'QR決済',
  card: 'クレジットカード',
  nisa: 'NISA',
  bond: '国債',
  cash: '現金',
};

export const BOND_TYPE_LABEL: Record<BondType, string> = {
  fixed3: '固定3年',
  fixed5: '固定5年',
  var10: '変動10年',
  other: 'その他',
};

/** 国債の種類ごとの満期までの標準年数(目安入力の補助用) */
export const BOND_TYPE_YEARS: Partial<Record<BondType, number>> = {
  fixed3: 3,
  fixed5: 5,
  var10: 10,
};

export const INCOME_TYPE_LABEL: Record<IncomeType, string> = {
  salary: '給与',
  misc: '雑所得',
  family: '親からの支給',
  reimbursement: '立替精算',
  other: '対象外',
};
