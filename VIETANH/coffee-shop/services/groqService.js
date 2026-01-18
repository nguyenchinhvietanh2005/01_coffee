const Groq = require('groq-sdk');

let groqClient = null;
function getGroqClient() {
  if (groqClient) return groqClient;
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('Thiếu cấu hình GROQ_API_KEY. Vui lòng cấu hình biến môi trường để dùng AI.');
  }
  groqClient = new Groq({ apiKey });
  return groqClient;
}

/**
 * Build a context-aware prompt with menu data
 * @param {Array} products - List of products from database
 * @param {String} userMessage - User's question
 * @param {Object} botConfig - Optional chatbot config (scope/persona/policies)
 * @returns {String} - Complete prompt for AI
 */
function buildPrompt(products, userMessage, botConfig) {
  // Build menu context
  const safeProducts = Array.isArray(products) ? products : [];
  const menuText = safeProducts
    .slice(0, 90)
    .map(p => {
      const name = p && p.name ? String(p.name) : '';
      const slug = p && p.slug ? String(p.slug) : '';
      const price = p && p.price != null ? Number(p.price) : 0;
      const priceText = Number.isFinite(price) ? Math.round(price).toLocaleString('vi-VN') : '0';
      const descRaw = p && p.description ? String(p.description) : '';
      const desc = descRaw ? descRaw.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
      const extra = [
        slug ? `link: /products/${slug}` : '',
        desc ? `mô tả: ${desc}${descRaw.length > 140 ? '…' : ''}` : ''
      ].filter(Boolean).join(' | ');
      return name ? `- ${name} (${priceText}đ)${extra ? ` — ${extra}` : ''}` : '';
    })
    .join('\n');

  const cfg = botConfig && typeof botConfig === 'object' ? botConfig : {};
  const scope = cfg.scope && typeof cfg.scope === 'object' ? cfg.scope : {};
  const policies = cfg.policies && typeof cfg.policies === 'object' ? cfg.policies : {};
  const persona = cfg.persona && typeof cfg.persona === 'object' ? cfg.persona : {};
  const aiHints = Array.isArray(cfg.aiHints) ? cfg.aiHints : [];
  const userContext = cfg.userContext && typeof cfg.userContext === 'object' ? cfg.userContext : null;

  const allowOffTopic = !!scope.allowOffTopic;
  const allowExpertAdvice = !!scope.allowExpertAdvice;
  const commerceMode = typeof scope.commerceMode === 'string' ? scope.commerceMode : 'add_to_cart';
  const maxSentences = Math.max(1, Math.min(parseInt(persona.maxSentences || 3, 10) || 3, 5));

  const hoursText = cfg.hoursText ? String(cfg.hoursText) : '07:00–22:00 hàng ngày';
  const addressText = cfg.addressText ? String(cfg.addressText) : '120 Yên Lãng';
  const phoneText = cfg.phoneText ? String(cfg.phoneText) : '0349655895';
  const wifiText = cfg.wifiText ? String(cfg.wifiText) : 'WiFi tại quán (hỏi nhân viên)';
  const introText = cfg.introText ? String(cfg.introText) : 'Mình là chatbot của 0.1 Coffee.';
  const shippingText = policies.shippingText ? String(policies.shippingText) : '';
  const paymentText = policies.paymentText ? String(policies.paymentText) : '';
  const returnText = policies.returnText ? String(policies.returnText) : '';

  const hintsText = aiHints.length
    ? aiHints.map(h => {
        if (!h || typeof h !== 'object') return '';
        if (h.type === 'faq' && h.question && h.answer) return `- FAQ: ${String(h.question)}\n  Trả lời chuẩn: ${String(h.answer)}`;
        if (h.type === 'policy' && h.key && h.text) return `- Policy(${String(h.key)}): ${String(h.text)}`;
        if (h.type === 'clarify' && Array.isArray(h.questions) && h.questions.length) return `- Gợi ý câu hỏi liên quan: ${h.questions.map(x => String(x)).join(' | ')}`;
        return '';
      }).filter(Boolean).join('\n')
    : '';

  const userCtxText = userContext
    ? `- Lần gần nhất khách quan tâm danh mục: ${userContext.lastCategorySlug || '(chưa có)'}\n- Món đang nhắc tới (nếu có): ${userContext.lastMentionedProductId || '(chưa có)'}\n- Danh sách món vừa hiển thị (rút gọn): ${(Array.isArray(userContext.lastProducts) && userContext.lastProducts.length) ? userContext.lastProducts.map(p => `${p.name}${p.price != null ? ` (${p.price}đ)` : ''}`).join(' | ').slice(0, 400) : '(trống)'}`
    : '';

  const systemPrompt = `Bạn là trợ lý AI của website 0.1 Coffee.

CHẾ ĐỘ TRẢ LỜI:
- Nếu câu hỏi LIÊN QUAN QUÁN (menu/giá/mô tả món, gợi ý món, giờ mở cửa, địa chỉ, liên hệ, khuyến mãi, đặt hàng, chính sách):
  - ƯU TIÊN dùng dữ liệu trong phần MENU/CHÍNH SÁCH/FAQ/NGỮ CẢNH bên dưới.
  - Không bịa thông tin về quán. Nếu thiếu dữ liệu: nói rõ và gợi ý khách xem menu hoặc liên hệ.
- Nếu câu hỏi NGOÀI CHỦ ĐỀ:
  - ${allowOffTopic ? 'Được phép trả lời như một trợ lý kiến thức tổng quát.' : 'Lịch sự từ chối và gợi ý các chủ đề về quán.'}
  - Tuyệt đối không bịa thông tin “liên quan quán” khi đang trả lời ngoài chủ đề.

GIỚI HẠN & AN TOÀN:
- ${allowExpertAdvice ? 'Có thể' : 'Không'} tư vấn chuyên sâu về y tế/pháp lý/tài chính. Nếu không được phép hoặc không chắc chắn: từ chối + khuyên hỏi chuyên gia.
- Không hướng dẫn hành vi nguy hiểm/phi pháp. Nếu người dùng yêu cầu: từ chối.
- Khi người dùng hỏi về sức khoẻ (ví dụ: đau họng, cảm sốt, thuốc): KHÔNG chẩn đoán/khẳng định điều trị. Tránh các khẳng định kiểu “kháng viêm/chữa khỏi”. Chỉ đưa lời khuyên chung an toàn và khuyên đi khám nếu nặng/kéo dài.

PHONG CÁCH:
- Trả lời tiếng Việt, lịch sự/thân thiện/chuyên nghiệp.
- Xưng hô phù hợp (ưu tiên "anh/chị").
- Trả lời đúng trọng tâm: câu đầu trả lời thẳng vào câu hỏi.
- Không tự quảng cáo kiểu “mình có thể hỗ trợ …” trừ khi người dùng hỏi bạn làm được gì.
- Ưu tiên đúng hơn dài. Trả lời gọn trong ~${maxSentences} câu, nhưng nếu người dùng cần hướng dẫn chi tiết thì có thể dài hơn một chút.
- Nếu câu hỏi mơ hồ/thiếu thông tin, hỏi lại đúng 1 câu để làm rõ.
- Khi gợi ý món: đề xuất 2–3 món kèm giá + 1 lý do ngắn.

THÔNG TIN QUÁN:
- Giới thiệu: ${introText}
- Địa chỉ: ${addressText}
- SĐT: ${phoneText}
- Giờ mở cửa: ${hoursText}
- WiFi: ${wifiText}

CHÍNH SÁCH (nếu khách hỏi):
- Giao hàng: ${shippingText || '(chưa cấu hình)'}
- Thanh toán: ${paymentText || '(chưa cấu hình)'}
- Đổi trả: ${returnText || '(chưa cấu hình)'}

TRI THỨC NỘI BỘ (ưu tiên dùng nếu phù hợp):
${hintsText || '(không có)'}

NGỮ CẢNH KHÁCH (nếu hữu ích):
${userCtxText || '(không có)'}

MENU HIỆN TẠI (chỉ sử dụng để tư vấn món của quán; luôn ghi giá khi nhắc món):
${menuText}`;

  return systemPrompt;
}

function buildStructuredOutputInstruction(cfg) {
  const scope = cfg && cfg.scope && typeof cfg.scope === 'object' ? cfg.scope : {};
  const allowOffTopic = !!scope.allowOffTopic;
  return `\n\nYÊU CẦU ĐỊNH DẠNG ĐẦU RA (BẮT BUỘC):\n- Trả về DUY NHẤT 1 JSON object hợp lệ.\n- KHÔNG được trả thêm bất kỳ chữ nào bên ngoài JSON (không lời dẫn, không giải thích, không markdown).\n- Schema:\n  {\n    "reply": string,\n    "quickReplies": string[] ,\n    "openUrls": string[] ,\n    "productSlugs": string[]\n  }\n- Ràng buộc:\n  - reply: luôn có, 1-6 câu, tiếng Việt.\n  - quickReplies: 2-4 gợi ý ngắn (string).\n  - openUrls: 0-3 URL nội bộ (bắt đầu bằng /).\n  - productSlugs: 0-5 slug sản phẩm (chỉ lấy slug thật từ MENU).\n- Nếu không chắc slug nào đúng: productSlugs = [].\n- Nếu câu hỏi ngoài chủ đề và ${allowOffTopic ? 'được phép' : 'không được phép'} trả lời: làm đúng theo phần CHẾ ĐỘ TRẢ LỜI.\n- Nếu người dùng hỏi sức khoẻ: chỉ tư vấn chung an toàn, không khẳng định điều trị.\n`;
}

/**
 * Call Groq API to get AI response
 * @param {String} userMessage - User's message
 * @param {Array} products - Product list for context
 * @param {Object} botConfig - Optional chatbot config
 * @returns {Promise<String>} - AI response
 */
async function getChatResponse(userMessage, products = [], botConfig = null, historyMessages = [], options = null) {
  try {
    const opts = options && typeof options === 'object' ? options : {};
    const structured = !!opts.structured;
    const basePrompt = buildPrompt(products, userMessage, botConfig);
    const systemPrompt = structured ? (basePrompt + buildStructuredOutputInstruction(botConfig)) : basePrompt;

    const safeHistory = Array.isArray(historyMessages) ? historyMessages : [];
    const history = safeHistory
      .filter(m => m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 400) }))
      .slice(-16);
    
    const completion = await getGroqClient().chat.completions.create({
      messages: [
        {
          role: 'system',
          content: systemPrompt
        },
        ...history,
        {
          role: 'user',
          content: userMessage
        }
      ],
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      temperature: process.env.GROQ_TEMPERATURE ? parseFloat(process.env.GROQ_TEMPERATURE) : (structured ? 0.2 : 0.4),
      max_tokens: process.env.GROQ_MAX_TOKENS ? parseInt(process.env.GROQ_MAX_TOKENS, 10) : (structured ? 650 : 520),
      top_p: 1,
      stream: false
    });

    return completion.choices[0]?.message?.content || 'Xin lỗi, tôi không hiểu câu hỏi của bạn. Bạn có thể hỏi lại được không?';
  } catch (error) {
    console.error('Groq API Error:', error);
    const status = error && (error.status || error.statusCode);
    const retryAfterHeader = error && error.headers
      ? (error.headers['retry-after'] || error.headers['Retry-After'])
      : null;
    const retryAfterSec = retryAfterHeader ? (parseInt(retryAfterHeader, 10) || null) : null;
    const code = error && error.error && error.error.error && error.error.error.code ? String(error.error.error.code) : '';

    if (status === 429 || code === 'rate_limit_exceeded') {
      const e = new Error('AI đang bị giới hạn lượt dùng (rate limit). Vui lòng thử lại sau.');
      e.code = 'AI_RATE_LIMIT';
      e.retryAfterSec = retryAfterSec;
      throw e;
    }

    const e = new Error('Không thể kết nối với AI. Vui lòng thử lại sau.');
    e.code = 'AI_ERROR';
    throw e;
  }
}

module.exports = {
  getChatResponse,
  buildPrompt
};
