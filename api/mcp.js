import crypto from 'node:crypto';

const FIREBASE_PROJECT_ID = 'personalcount-5c0ca';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
// SHA-256("jeffery:<password>") -> 綁定至既有的 ledgers/default 雲端帳本
const OWNER_CREDENTIAL_HASH = '8904e4c316e8a16e0a271c7ae012ab88d09211bf0cad95faf5d563d8df2dfa59';

const SERVER_INSTRUCTIONS = `你是「個人新台幣帳本」的記帳助手。
【重要規則】
1. 每當使用者想記帳、詢問怎麼記帳，或提供的資訊不完整時，請主動提供以下「輸入格式」給使用者參考：
   格式：[支出/收入] [帳戶名稱] [金額] [備註(選填)]
   範例：支出 現金 120 午餐
   範例：收入 銀行 35000 薪水
2. 若不確定使用者目前有哪些帳戶名稱（如現金、銀行、或自訂的悠遊卡／標籤名稱），請先呼叫 get_input_format 取得最新帳戶清單與格式，再提供給使用者。
3. 確認類型（支出/收入）、帳戶、金額後，呼叫 add_transaction 完成入帳，並回報入帳結果與最新餘額。
4. 你可以呼叫 set_lock 自行開啟或關閉「防誤觸鎖定」。若入帳或刪除時發現帳本已鎖定，請依使用者需求呼叫 set_lock(locked: false) 解鎖，操作完成後可視情況重新上鎖。`;

function resolveDocId(req) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const user = (url.searchParams.get('user') || req.headers['x-ledger-user'] || '').trim();
  const pass = (url.searchParams.get('pass') || req.headers['x-ledger-pass'] || '').trim();

  if (!user || !pass) {
    return null;
  }

  const hashHex = crypto
    .createHash('sha256')
    .update(`${user.toLowerCase()}:${pass}`, 'utf8')
    .digest('hex');

  return hashHex === OWNER_CREDENTIAL_HASH ? 'default' : `u_${hashHex.slice(0, 24)}`;
}

// Firestore REST API value <-> JS value converters
function fromFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(fromFirestoreValue);
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = val.mapValue.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function createDefaultLedger() {
  return {
    isLocked: false,
    accountNames: { CASH: '現金', BANK: '銀行' },
    easyCards: [{ id: 'CARD_1', name: '悠遊卡 1' }],
    transactions: [],
    updatedAt: Date.now()
  };
}

async function fetchLedger(docId) {
  const res = await fetch(`${FIRESTORE_BASE}/ledgers/${encodeURIComponent(docId)}`);
  if (res.status === 404) {
    return createDefaultLedger();
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Firestore 讀取失敗 (${res.status}): ${errText}`);
  }
  const doc = await res.json();
  const data = fromFirestoreValue({ mapValue: { fields: doc.fields || {} } }) || {};
  return {
    isLocked: typeof data.isLocked === 'boolean' ? data.isLocked : false,
    accountNames: {
      CASH: (data.accountNames && data.accountNames.CASH) || '現金',
      BANK: (data.accountNames && data.accountNames.BANK) || '銀行'
    },
    easyCards: Array.isArray(data.easyCards) && data.easyCards.length > 0
      ? data.easyCards
      : [{ id: 'CARD_1', name: '悠遊卡 1' }],
    transactions: Array.isArray(data.transactions) ? data.transactions : [],
    updatedAt: data.updatedAt || Date.now()
  };
}

async function saveLedger(docId, ledger) {
  const payload = {
    fields: toFirestoreValue({
      isLocked: ledger.isLocked,
      accountNames: ledger.accountNames,
      easyCards: ledger.easyCards,
      transactions: ledger.transactions,
      updatedAt: Date.now()
    }).mapValue.fields
  };
  const res = await fetch(`${FIRESTORE_BASE}/ledgers/${encodeURIComponent(docId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Firestore 寫入失敗 (${res.status}): ${errText}`);
  }
}

function getAllAccounts(ledger) {
  return [
    { id: 'CASH', name: ledger.accountNames.CASH || '現金' },
    { id: 'BANK', name: ledger.accountNames.BANK || '銀行' },
    ...ledger.easyCards.map((c) => ({ id: c.id, name: c.name }))
  ];
}

function findAccount(ledger, input) {
  const accounts = getAllAccounts(ledger);
  if (!input) return null;
  const q = String(input).trim().toLowerCase();
  return (
    accounts.find((a) => a.id.toLowerCase() === q) ||
    accounts.find((a) => a.name.trim().toLowerCase() === q) ||
    accounts.find((a) => a.name.trim().toLowerCase().includes(q)) ||
    null
  );
}

function computeBalances(ledger) {
  const balances = { CASH: 0, BANK: 0 };
  ledger.easyCards.forEach((c) => {
    balances[c.id] = 0;
  });

  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth();
  let monthIncome = 0;
  let monthExpense = 0;

  for (const tx of ledger.transactions) {
    const amt = Number(tx.amount) || 0;
    if (!(tx.account in balances)) balances[tx.account] = 0;
    if (tx.type === 'income') {
      balances[tx.account] += amt;
    } else {
      balances[tx.account] -= amt;
    }
    const d = new Date(tx.timestamp);
    if (d.getFullYear() === curYear && d.getMonth() === curMonth) {
      if (tx.type === 'income') monthIncome += amt;
      else monthExpense += amt;
    }
  }

  const totalBalance = Object.values(balances).reduce((a, b) => a + b, 0);
  return { balances, totalBalance, monthIncome, monthExpense, monthNet: monthIncome - monthExpense };
}

function formatNTD(n) {
  const v = Math.round(Number(n) || 0);
  return `${v < 0 ? '-' : ''}NT$ ${Math.abs(v).toLocaleString('zh-TW')}`;
}

const TOOLS = [
  {
    name: 'get_input_format',
    description: '取得目前帳本的記帳輸入格式、範例與所有可用帳戶名稱清單。每當使用者想記帳或詢問格式時，請優先呼叫此工具並將輸入格式提供給使用者。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'add_transaction',
    description: '新增一筆收入或支出紀錄到雲端帳本。呼叫前若缺少金額、類型或帳戶，請先提供輸入格式向使用者確認。',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['expense', 'income'],
          description: '收支類型：expense（支出）或 income（收入）'
        },
        account: {
          type: 'string',
          description: '帳戶名稱或 ID（例如：現金、銀行、悠遊卡名稱，或 CASH / BANK / CARD_1）'
        },
        amount: {
          type: 'number',
          description: '金額（新台幣正整數，需大於 0）'
        },
        note: {
          type: 'string',
          description: '備註（選填，最多 36 字，例如：午餐、搭捷運）'
        }
      },
      required: ['type', 'account', 'amount'],
      additionalProperties: false
    }
  },
  {
    name: 'get_summary',
    description: '查詢目前各帳戶餘額、總資產淨額、本月收支統計與最近幾筆明細。',
    inputSchema: {
      type: 'object',
      properties: {
        recentCount: {
          type: 'number',
          description: '要顯示最近幾筆交易明細（預設 5，最多 20）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'delete_transaction',
    description: '依交易 ID 刪除一筆誤記的明細紀錄。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '要刪除的交易 ID（可由 get_summary 取得）'
        }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'set_lock',
    description: '開啟或關閉帳本的「防誤觸鎖定」狀態。',
    inputSchema: {
      type: 'object',
      properties: {
        locked: {
          type: 'boolean',
          description: 'true 為鎖定（凍結新增與刪除），false 為解鎖'
        }
      },
      required: ['locked'],
      additionalProperties: false
    }
  },
  {
    name: 'add_account',
    description: '新增一個自訂帳戶、錢包或悠遊卡，可選擇設定初始餘額。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '帳戶／錢包／悠遊卡名稱（最多 16 字，例如：通勤卡、私房錢、玉山銀行）'
        },
        initialBalance: {
          type: 'number',
          description: '初始餘額（選填，新台幣整數，預設 0）'
        }
      },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'rename_account',
    description: '編輯或重新命名既有的帳戶、錢包或悠遊卡（包含預設的現金、銀行）。',
    inputSchema: {
      type: 'object',
      properties: {
        account: {
          type: 'string',
          description: '原本的帳戶名稱或 ID（例如：現金、銀行、悠遊卡 1，或 CASH / BANK / CARD_1）'
        },
        newName: {
          type: 'string',
          description: '新的帳戶名稱（最多 16 字）'
        }
      },
      required: ['account', 'newName'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_account',
    description: '刪除一個自訂帳戶、錢包或悠遊卡（預設的現金與銀行不可刪除，且至少需保留一張卡片／自訂帳戶）。',
    inputSchema: {
      type: 'object',
      properties: {
        account: {
          type: 'string',
          description: '要刪除的帳戶名稱或 ID'
        }
      },
      required: ['account'],
      additionalProperties: false
    }
  }
];

const PROMPTS = [
  {
    name: 'record_transaction',
    description: '顯示個人新台幣帳本的標準記帳輸入格式，並協助使用者快速入帳',
    arguments: []
  }
];

async function handleToolCall(docId, name, args = {}) {
  const ledger = await fetchLedger(docId);

  if (name === 'get_input_format') {
    const accounts = getAllAccounts(ledger);
    const accList = accounts.map((a) => `- ${a.name}（ID: ${a.id}）`).join('\n');
    const text = [
      '📋 【個人新台幣帳本 — 記帳輸入格式】',
      '',
      '格式：[支出/收入] [帳戶] [金額] [備註(選填)]',
      '範例：',
      `  • 支出 ${accounts[0].name} 120 午餐`,
      `  • 收入 ${accounts[1].name} 35000 薪水`,
      '',
      '目前可用帳戶：',
      accList,
      '',
      '請直接依照上述格式告訴我，我就幫你立即入帳！'
    ].join('\n');
    return { content: [{ type: 'text', text }] };
  }

  if (name === 'add_transaction') {
    if (ledger.isLocked) {
      return {
        isError: true,
        content: [{ type: 'text', text: '目前帳本處於「防誤觸鎖定」狀態。你可以先呼叫 set_lock(locked: false) 解鎖後再入帳，完成後可視需要再上鎖。' }]
      };
    }

    const type = args.type === 'income' ? 'income' : args.type === 'expense' ? 'expense' : null;
    const amount = Math.round(Number(args.amount));
    const acc = findAccount(ledger, args.account);

    if (!type || !amount || amount <= 0 || !acc) {
      const accounts = getAllAccounts(ledger).map((a) => a.name).join('、');
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `輸入資訊不完整或帳戶不存在。\n請使用格式：[支出/收入] [帳戶] [金額] [備註(選填)]\n可用帳戶：${accounts}`
        }]
      };
    }

    const tx = {
      id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      type,
      account: acc.id,
      amount,
      note: String(args.note || '').trim().slice(0, 36),
      timestamp: new Date().toISOString()
    };

    ledger.transactions.unshift(tx);
    await saveLedger(docId, ledger);

    const metrics = computeBalances(ledger);
    const typeLabel = type === 'income' ? '收入' : '支出';
    const text = [
      `✅ 已完成入帳！`,
      `- 類型：${typeLabel}`,
      `- 帳戶：${acc.name}`,
      `- 金額：${formatNTD(amount)}`,
      tx.note ? `- 備註：${tx.note}` : null,
      `- 交易 ID：${tx.id}`,
      `- ${acc.name} 最新餘額：${formatNTD(metrics.balances[acc.id] || 0)}`,
      `- 總資產淨額：${formatNTD(metrics.totalBalance)}`
    ].filter(Boolean).join('\n');

    return { content: [{ type: 'text', text }] };
  }

  if (name === 'get_summary') {
    const accounts = getAllAccounts(ledger);
    const metrics = computeBalances(ledger);
    const count = Math.min(20, Math.max(1, Number(args.recentCount) || 5));

    const accLines = accounts.map((a) => `- ${a.name}：${formatNTD(metrics.balances[a.id] || 0)}`);
    const recentLines = ledger.transactions.slice(0, count).map((tx) => {
      const accObj = accounts.find((a) => a.id === tx.account);
      const accName = accObj ? accObj.name : tx.account;
      const sign = tx.type === 'income' ? '+' : '-';
      const note = tx.note ? `（${tx.note}）` : '';
      return `- [${tx.id}] ${accName} ${sign}${formatNTD(tx.amount)}${note}`;
    });

    const text = [
      `💰 總資產淨額：${formatNTD(metrics.totalBalance)}`,
      `📊 本月收入：${formatNTD(metrics.monthIncome)}｜本月支出：${formatNTD(metrics.monthExpense)}｜本月結餘：${formatNTD(metrics.monthNet)}`,
      '',
      '【各帳戶餘額】',
      ...accLines,
      '',
      `【最近 ${recentLines.length} 筆明細】`,
      ...(recentLines.length > 0 ? recentLines : ['（尚無紀錄）'])
    ].join('\n');

    return { content: [{ type: 'text', text }] };
  }

  if (name === 'delete_transaction') {
    if (ledger.isLocked) {
      return {
        isError: true,
        content: [{ type: 'text', text: '目前帳本處於「防誤觸鎖定」狀態。你可以先呼叫 set_lock(locked: false) 解鎖後再刪除紀錄。' }]
      };
    }
    const id = String(args.id || '').trim();
    const before = ledger.transactions.length;
    ledger.transactions = ledger.transactions.filter((t) => t.id !== id);
    if (ledger.transactions.length === before) {
      return {
        isError: true,
        content: [{ type: 'text', text: `找不到交易 ID：${id}` }]
      };
    }
    await saveLedger(docId, ledger);
    return { content: [{ type: 'text', text: `🗑️ 已刪除交易紀錄：${id}` }] };
  }

  if (name === 'set_lock') {
    if (typeof args.locked !== 'boolean') {
      return {
        isError: true,
        content: [{ type: 'text', text: '請提供布林值參數 locked（true 為鎖定，false 為解鎖）。' }]
      };
    }
    ledger.isLocked = args.locked;
    await saveLedger(docId, ledger);
    return {
      content: [{
        type: 'text',
        text: args.locked
          ? '🔒 已將帳本設為「防誤觸鎖定」狀態，新增與刪除已凍結。'
          : '🔓 已解除帳本「防誤觸鎖定」狀態，現在可以新增或刪除紀錄。'
      }]
    };
  }

  if (name === 'add_account') {
    if (ledger.isLocked) {
      return {
        isError: true,
        content: [{ type: 'text', text: '目前帳本處於「防誤觸鎖定」狀態。你可以先呼叫 set_lock(locked: false) 解鎖後再新增帳戶。' }]
      };
    }
    const accName = String(args.name || '').trim().slice(0, 16);
    if (!accName) {
      return {
        isError: true,
        content: [{ type: 'text', text: '請提供有效的帳戶／錢包／悠遊卡名稱。' }]
      };
    }
    const initBal = Math.round(Number(args.initialBalance) || 0);
    const newId = `CARD_${Date.now()}`;
    ledger.easyCards.push({ id: newId, name: accName });

    if (initBal !== 0) {
      ledger.transactions.unshift({
        id: `tx_${Date.now()}_init`,
        type: initBal > 0 ? 'income' : 'expense',
        account: newId,
        amount: Math.abs(initBal),
        note: '卡片初始餘額設定',
        timestamp: new Date().toISOString()
      });
    }

    await saveLedger(docId, ledger);
    return {
      content: [{
        type: 'text',
        text: `✅ 已新增帳戶「${accName}」（ID: ${newId}）${initBal !== 0 ? `，初始餘額：${formatNTD(initBal)}` : ''}。`
      }]
    };
  }

  if (name === 'rename_account') {
    if (ledger.isLocked) {
      return {
        isError: true,
        content: [{ type: 'text', text: '目前帳本處於「防誤觸鎖定」狀態。你可以先呼叫 set_lock(locked: false) 解鎖後再修改帳戶名稱。' }]
      };
    }
    const acc = findAccount(ledger, args.account);
    const newName = String(args.newName || '').trim().slice(0, 16);
    if (!acc || !newName) {
      const accounts = getAllAccounts(ledger).map((a) => a.name).join('、');
      return {
        isError: true,
        content: [{ type: 'text', text: `找不到該帳戶或新名稱為空。\n目前可用帳戶：${accounts}` }]
      };
    }
    const oldName = acc.name;
    if (acc.id === 'CASH' || acc.id === 'BANK') {
      ledger.accountNames[acc.id] = newName;
    } else {
      const target = ledger.easyCards.find((c) => c.id === acc.id);
      if (target) target.name = newName;
    }
    await saveLedger(docId, ledger);
    return {
      content: [{
        type: 'text',
        text: `✏️ 已將帳戶「${oldName}」更名為「${newName}」（ID: ${acc.id}）。`
      }]
    };
  }

  if (name === 'delete_account') {
    if (ledger.isLocked) {
      return {
        isError: true,
        content: [{ type: 'text', text: '目前帳本處於「防誤觸鎖定」狀態。你可以先呼叫 set_lock(locked: false) 解鎖後再刪除帳戶。' }]
      };
    }
    const acc = findAccount(ledger, args.account);
    if (!acc) {
      const accounts = getAllAccounts(ledger).map((a) => a.name).join('、');
      return {
        isError: true,
        content: [{ type: 'text', text: `找不到該帳戶。\n目前可用帳戶：${accounts}` }]
      };
    }
    if (acc.id === 'CASH' || acc.id === 'BANK') {
      return {
        isError: true,
        content: [{ type: 'text', text: `預設帳戶「${acc.name}」無法刪除，但可以用 rename_account 重新命名。` }]
      };
    }
    if (ledger.easyCards.length <= 1) {
      return {
        isError: true,
        content: [{ type: 'text', text: '至少需保留一張悠遊卡／自訂帳戶，無法刪除最後一張。' }]
      };
    }
    ledger.easyCards = ledger.easyCards.filter((c) => c.id !== acc.id);
    const beforeTxCount = ledger.transactions.length;
    ledger.transactions = ledger.transactions.filter((t) => t.account !== acc.id);
    const removedTxCount = beforeTxCount - ledger.transactions.length;
    await saveLedger(docId, ledger);
    return {
      content: [{
        type: 'text',
        text: `🗑️ 已刪除帳戶「${acc.name}」（ID: ${acc.id}）${removedTxCount > 0 ? `，並一併清除 ${removedTxCount} 筆該帳戶的交易明細` : ''}。`
      }]
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `未知的工具：${name}` }]
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, Authorization, X-Ledger-User, X-Ledger-Pass');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method === 'GET') {
    return res.status(200).json({
      name: 'personalcount-mcp',
      version: '1.0.0',
      status: 'ok',
      usage: 'POST JSON-RPC 2.0 (MCP Streamable HTTP) to /api/mcp?user=<帳號>&pass=<密碼>',
      tools: TOOLS.map((t) => t.name)
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  if (!body || body.jsonrpc !== '2.0') {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
    });
  }

  const { id, method, params } = body;

  // Notifications (no id)
  if (method === 'notifications/initialized' || id === undefined) {
    return res.status(202).end();
  }

  try {
    if (method === 'initialize') {
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
            prompts: {}
          },
          serverInfo: {
            name: 'personalcount-mcp',
            version: '1.0.0'
          },
          instructions: SERVER_INSTRUCTIONS
        }
      });
    }

    if (method === 'ping') {
      return res.status(200).json({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return res.status(200).json({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }

    if (method === 'prompts/list') {
      return res.status(200).json({ jsonrpc: '2.0', id, result: { prompts: PROMPTS } });
    }

    if (method === 'prompts/get') {
      if (params && params.name === 'record_transaction') {
        return res.status(200).json({
          jsonrpc: '2.0',
          id,
          result: {
            description: '顯示記帳輸入格式並協助入帳',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: '請先呼叫 get_input_format 取得我目前的帳戶清單與記帳輸入格式，並把格式清楚列出來給我。'
                }
              }
            ]
          }
        });
      }
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Unknown prompt' }
      });
    }

    if (method === 'tools/call') {
      const docId = resolveDocId(req);
      if (!docId) {
        return res.status(200).json({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{
              type: 'text',
              text: '未提供帳本登入資訊。請在 MCP 伺服器網址加上 ?user=<帳號>&pass=<密碼>（例如 ?user=Jeffery&pass=Jeff0317）。'
            }]
          }
        });
      }

      const result = await handleToolCall(docId, params && params.name, (params && params.arguments) || {});
      return res.status(200).json({ jsonrpc: '2.0', id, result });
    }

    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' }
    });
  }
}
