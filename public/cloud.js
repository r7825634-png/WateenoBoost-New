
const createClient = window.supabase?.createClient;

const APP_CONFIG = window.WB_CONFIG || {};
let sb = null, session = null, cloudTasks = [], channel = null, authSubscription = null;
let currentWallet = null, currentTransactions = [], pendingReviews = [], ownedTasks = [], myCompletions = [], myPromoCompletions = [], currentRole = "user", ownerPromo = null, promoReviews = [], currentProfilePhone = "";

let dailyRewardState = {
  last_claim_at: null,
  next_claim_at: null,
  can_claim: true
};

// بيانات التحقق من الهاتف
let phoneVerificationState = {
  phone: null,
  verified: false,
  pending: false
};

// بيانات القسائم وطلبات الشحن
let rewardCoupons = [];
let purchaseRequests = [];
let adminUsersCache = [];
let adminUsersVisible = 30;
let appAnnouncements = [];

// أسماء دوال Supabase
const RPC = {
  createCoupon: "admin_create_reward_coupon",
  redeemCoupon: "redeem_reward_coupon",
  listCoupons: "admin_list_reward_coupons",
  submitPurchase: "submit_purchase_request",
  listPurchases: "admin_list_purchase_requests",
  reviewPurchase: "admin_review_purchase_request"
};

const $ = (id) => document.getElementById(id);

function isEmailVerified(user=session?.user){
  return !!(user?.email_confirmed_at || user?.confirmed_at);
}

function validateEmail(email){
  const clean=String(email||"").trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)){
    throw new Error("أدخل بريداً إلكترونياً صحيحاً ويمكنك استقبال الرسائل عليه");
  }
  return clean;
}

const status = (msg, bad=false) => {
  const el=$("cloudStatus") || $("gateStatus");
  if(el){
    el.textContent=msg;
    el.style.color=bad?"#fda4af":"#86efac";
  }
};

const fail = (e) => {
  throw new Error(e?.message || "حدث خطأ غير متوقع في الاتصال بالخادم");
};

const notify = (msg) => {
  if(typeof window.toast==="function") window.toast(msg);
  else alert(msg);
};

function setAuthFeedback(message="",kind="info"){
  const el=$("authFeedback");
  if(!el) return;
  el.textContent=message;
  el.className="auth-feedback"+(message?" show "+kind:"");
}

function setAuthBusy(id,busy,label){
  const el=$(id);
  if(!el) return;
  if(busy){
    el.dataset.originalText=el.textContent;
    el.textContent=label||"جارٍ التنفيذ...";
    el.disabled=true;
  }else{
    el.textContent=el.dataset.originalText||el.textContent;
    el.disabled=false;
    delete el.dataset.originalText;
  }
}

function safe(v=""){
  return String(v).replace(/[&<>"']/g,c=>({
    "&":"&amp;",
    "<":"&lt;",
    ">":"&gt;",
    '"':"&quot;",
    "'":"&#39;"
  }[c]));
}

function mapTask(t){
  const owner=t.owner || {};
  return {
    id:t.id,
    type:t.task_type,
    owner:owner.handle || t.target_handle,
    targetHandle:t.target_handle,
    display:owner.display_name || t.target_handle,
    avatar:t.preview_image_url || owner.avatar_url || "",
    url:t.target_url,
    image:t.preview_image_url || "",
    qty:t.remaining_count,
    requestedQty:t.requested_count,
    reward:t.reward_per_completion,
    created:new Date(t.created_at).getTime(),
    createdBy:t.owner_id,
    ownerId:t.owner_id,
    status:t.status,
    seed:false
  };
}

// ========================================
// المكافأة اليومية: 20 عملة كل 24 ساعة
// ========================================

async function refreshDailyReward(){
  if(!sb || !session?.user){
    dailyRewardState = {
      last_claim_at:null,
      next_claim_at:null,
      can_claim:true
    };

    if(typeof window.renderDailyReward==="function"){
      window.renderDailyReward(null);
    }

    return dailyRewardState;
  }

  const {data,error}=await sb.rpc("get_daily_reward_status");

  if(error) fail(error);

  dailyRewardState = Array.isArray(data)
    ? (data[0] || dailyRewardState)
    : (data || dailyRewardState);

  if(typeof window.renderDailyReward==="function"){
    window.renderDailyReward(dailyRewardState);
  }

  return dailyRewardState;
}

async function claimDailyReward(){
  if(!sb || !session?.user){
    throw new Error("سجّل الدخول أولاً");
  }

  const {error}=await sb.rpc("claim_daily_reward");

  if(error) fail(error);

  await refresh();

  notify("مبروك! تمت إضافة 20 عملة إلى محفظتك.");

  return dailyRewardState;
}

// ========================================
// التحقق من رقم الهاتف عبر SMS
// ========================================

function normalizePhone(phone){
  let value=String(phone||"").trim().replace(/[\s()-]/g,"");

  if(!value) throw new Error("أدخل رقم الهاتف الحقيقي");

  if(!/^\+[1-9]\d{7,14}$/.test(value)){
    throw new Error("أدخل رقم الهاتف بالصيغة الدولية، مثال: +9677XXXXXXXX");
  }

  return value;
}

async function requestPhoneVerification(phone){
  if(!sb || !session?.user){
    throw new Error("يجب تسجيل الدخول أولاً قبل توثيق رقم الهاتف");
  }

  const cleanPhone=normalizePhone(phone);

  const {error}=await sb.auth.updateUser({
    phone:cleanPhone
  });

  if(error){
    phoneVerificationState={
      phone:cleanPhone,
      verified:false,
      pending:false
    };

    throw new Error(
      "تعذر إرسال رمز SMS. تحقق من إعداد خدمة الرسائل أو جرّب إعادة الإرسال. التفاصيل: "+error.message
    );
  }

  phoneVerificationState={
    phone:cleanPhone,
    verified:false,
    pending:true
  };

  notify("تم طلب رمز التحقق عبر SMS. أدخل الرمز الذي وصلك.");

  return true;
}

async function verifyPhoneCode(phone,code){
  if(!sb) throw new Error("اربط Supabase أولاً");

  const cleanPhone=normalizePhone(phone);
  const token=String(code||"").trim();

  if(!/^\d{6}$/.test(token)){
    throw new Error("أدخل رمز التحقق المكون من 6 أرقام");
  }

  const {data,error}=await sb.auth.verifyOtp({
    phone:cleanPhone,
    token,
    type:"phone_change"
  });

  if(error) fail(error);

  session=data.session || session;

  phoneVerificationState={
    phone:cleanPhone,
    verified:true,
    pending:false
  };

  notify("تم توثيق رقم الهاتف بنجاح.");

  await refresh();

  return data;
}

async function resendPhoneCode(phone){
  if(!sb || !session?.user){
    throw new Error("سجّل الدخول أولاً");
  }

  const cleanPhone=normalizePhone(phone);

  const {error}=await sb.auth.resend({
    type:"phone_change",
    phone:cleanPhone
  });

  if(error) fail(error);

  phoneVerificationState={
    phone:cleanPhone,
    verified:false,
    pending:true
  };

  notify("تم طلب إعادة إرسال رمز SMS.");

  return true;
}

// البريد الإلكتروني لا يثبت ملكية رقم الهاتف.
async function resendEmailVerification(email){
  if(!sb) throw new Error("اربط Supabase أولاً");

  const cleanEmail=String(email||"").trim().toLowerCase();

  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)){
    throw new Error("أدخل بريداً إلكترونياً صحيحاً");
  }

  const {error}=await sb.auth.resend({
    type:"signup",
    email:cleanEmail
  });

  if(error) fail(error);

  notify("تم طلب إعادة إرسال رابط تأكيد البريد الإلكتروني. افتح الرسالة لإكمال التفعيل.");

  return true;
}

function getPhoneVerificationStatus(){
  const user=session?.user;

  return {
    phone:user?.phone || phoneVerificationState.phone || null,
    verified:!!user?.phone_confirmed_at,
    pending:!!user?.new_phone || phoneVerificationState.pending
  };
}

// ========================================
// القسائم الترويجية
// ========================================

async function createRewardCoupon(coins,validHours=48){
  if(!session?.user) throw new Error("سجّل الدخول أولاً");
  if(currentRole!=="admin") throw new Error("هذه الميزة للمالك أو المطور فقط");
  const amount=Number(coins);
  const hours=Number(validHours);
  if(!Number.isSafeInteger(amount) || amount<1 || amount>1000000){
    throw new Error("أدخل عدد عملات صحيحاً بين 1 و1,000,000");
  }
  if(![24,48].includes(hours)){
    throw new Error("مدة الصلاحية يجب أن تكون 24 أو 48 ساعة");
  }
  const {data,error}=await sb.rpc(RPC.createCoupon,{
    p_coins:amount,
    p_valid_hours:hours
  });

  if(error) fail(error);

  // الدالة في Supabase ترجع الكود كنص text،
  // لذلك يجب دعم النص مباشرة، وليس افتراض أن النتيجة كائن.
  const result=Array.isArray(data)?data[0]:data;

  const code=typeof result==="string"
    ?result.trim()
    :result?.code || result?.coupon_code || result?.redeem_code;

  if(!code){
    throw new Error("لم يرجع الخادم كود القسيمة. تحقق من نتيجة دالة Supabase قبل إعادة المحاولة.");
  }

  await loadRewardCoupons();

  notify("تم إنشاء القسيمة بنجاح.");

  // لا نستخدم spread على النص حتى لا يتحول إلى خصائص أحرف.
  const resultObject=(
    result && typeof result==="object"
  )?result:{};

  return {
    ...resultObject,
    code,
    coins:amount,
    valid_hours:hours
  };
}

async function loadRewardCoupons(){
  if(!session?.user || currentRole!=="admin"){
    rewardCoupons=[];
    return rewardCoupons;
  }

  const {data,error}=await sb.rpc(RPC.listCoupons);

  if(error) fail(error);

  rewardCoupons=data||[];

  if(typeof window.renderRewardCoupons==="function"){
    window.renderRewardCoupons(rewardCoupons);
  }

  return rewardCoupons;
}

async function redeemRewardCoupon(code){
  if(!session?.user) throw new Error("سجّل الدخول أولاً");

  const cleanCode=String(code||"").trim().toUpperCase();

  if(!/^[A-Z0-9-]{4,40}$/.test(cleanCode)){
    throw new Error("أدخل كود قسيمة صحيحاً");
  }

  const {data,error}=await sb.rpc(RPC.redeemCoupon,{
    p_code:cleanCode
  });

  if(error) fail(error);

  await refresh();

  notify("تم استخدام القسيمة وإضافة العملات إلى محفظتك.");

  return data;
}

// ========================================
// الباقات وطلبات الدفع
// ========================================

const WATEENO_PACKAGES=[
  {coins:250,price:150},
  {coins:500,price:250},
  {coins:1000,price:400},
  {coins:2000,price:700},
  {coins:4000,price:1200},
  {coins:5000,price:2000}
];

function getPackages(){
  return WATEENO_PACKAGES.map(x=>({...x}));
}

async function submitPurchaseRequest({
  coins,
  wallet,
  transactionCode,
  payerWalletOrNote="",
  receiptFile=null
}){
  if(!session?.user) throw new Error("سجّل الدخول أولاً");
  if(!currentProfilePhone) throw new Error("أضف رقم هاتفك الحقيقي واحفظه من قسم حسابي قبل شراء الباقة");
  const allowedWallets=["جيب","جوالي"];
  if(!allowedWallets.includes(wallet)) throw new Error("اختر محفظة جيب أو محفظة جوالي");
  const code=String(transactionCode||"").trim();
  if(code.length<4 || code.length>200) throw new Error("أدخل رقم العملية أو كود التحويل الصحيح");
  const note=String(payerWalletOrNote||"").trim();
  if(note.length>300) throw new Error("الملاحظة لا تتجاوز 300 حرف");
  if(receiptFile && (!/^image\/(jpeg|png|webp)$/.test(receiptFile.type)||receiptFile.size>5*1024*1024)){
    throw new Error("صورة الإيصال يجب أن تكون JPG أو PNG أو WEBP وبحجم لا يتجاوز 5 ميغابايت");
  }
  const {data:pack,error:packageError}=await sb.from("coin_packages")
    .select("id,coins,price_yer").eq("coins",Number(coins)).eq("active",true).maybeSingle();
  if(packageError) fail(packageError);
  if(!pack) throw new Error("الباقة المختارة غير متاحة حالياً");
  const {data:requestId,error}=await sb.rpc("create_recharge_request",{
    p_package_id:pack.id,
    p_payment_method:wallet,
    p_transfer_reference:code,
    p_payer_wallet_or_note:note||null
  });
  if(error) fail(error);
  let receiptError=null;
  if(receiptFile){
    const ext=receiptFile.type==="image/jpeg"?"jpg":receiptFile.type.split("/")[1];
    const path=session.user.id+"/"+requestId+"/"+crypto.randomUUID()+"."+ext;
    const {error:uploadError}=await sb.storage.from("recharge-receipts").upload(path,receiptFile,{
      upsert:false,contentType:receiptFile.type
    });
    if(uploadError) receiptError=uploadError.message;
    else{
      const {error:attachError}=await sb.rpc("attach_recharge_receipt",{
        p_request_id:requestId,p_receipt_path:path
      });
      if(attachError){
        receiptError=attachError.message;
        await sb.storage.from("recharge-receipts").remove([path]);
      }
    }
  }
  notify(receiptError
    ?"تم إنشاء طلب الشحن، لكن تعذر إرفاق الصورة. يمكنك إبلاغ الدعم."
    :"تم إرسال طلب شراء الباقة للمراجعة.");
  return {id:requestId,receiptError};
}
async function loadPurchaseRequests(){
  if(!session?.user || currentRole!=="admin"){purchaseRequests=[];return purchaseRequests;}
  const {data,error}=await sb.rpc("admin_list_recharge_requests");
  if(error) fail(error);
  purchaseRequests=await Promise.all((data||[]).map(async item=>{
    if(!item.receipt_path)return item;
    const {data:signed,error:signedError}=await sb.storage.from("recharge-receipts").createSignedUrl(item.receipt_path,3600);
    return {...item,receipt_url:signedError?null:signed?.signedUrl||null};
  }));
  if(typeof window.renderPurchaseRequests==="function") window.renderPurchaseRequests(purchaseRequests);
  return purchaseRequests;
}
async function reviewPurchaseRequest(requestId,approve,adminNote=""){
  if(!session?.user || currentRole!=="admin") throw new Error("ليس لديك صلاحية اعتماد طلبات الشحن");
  if(!requestId) throw new Error("رقم طلب الشحن غير صحيح");

  const reviewedRequest=purchaseRequests.find(item=>String(item.id)===String(requestId));
  const receiptPath=reviewedRequest?.receipt_path||null;

  const {data,error}=await sb.rpc("admin_review_recharge",{
    p_request_id:requestId,
    p_approve:!!approve
  });
  if(error) fail(error);

  let receiptCleanupWarning=false;
  if(receiptPath){
    const {error:removeError}=await sb.storage
      .from("recharge-receipts")
      .remove([receiptPath]);

    if(removeError){
      receiptCleanupWarning=true;
    }else{
      const {error:clearError}=await sb.rpc("admin_clear_recharge_receipt",{
        p_request_id:requestId
      });
      if(clearError) receiptCleanupWarning=true;
    }
  }

  await refresh();
  await loadPurchaseRequests();

  notify(receiptCleanupWarning
    ?"تم اتخاذ القرار وحفظه، لكن تعذر إكمال حذف صورة الإيصال. يرجى إعادة المحاولة أو مراجعة التخزين."
    :approve
      ?"تم اعتماد طلب الشحن وإضافة العملات، وحُذفت صورة الإيصال."
      :"تم رفض طلب الشحن وحُذفت صورة الإيصال."
  );
  return data;
}
// ========================================
// إعلانات التطبيق وإشعارات المالك
// ========================================
async function loadAnnouncements(){
  if(!sb || !session?.user){
    appAnnouncements=[];
    if(typeof window.renderAnnouncements==="function") window.renderAnnouncements([]);
    return appAnnouncements;
  }
  const {data,error}=await sb.from("app_announcements")
    .select("id,title,body,target_url,created_at")
    .eq("active",true)
    .order("created_at",{ascending:false})
    .limit(30);
  if(error) fail(error);
  appAnnouncements=data||[];
  if(typeof window.renderAnnouncements==="function") window.renderAnnouncements(appAnnouncements);
  return appAnnouncements;
}

async function sendAnnouncement({title,body,url=""}={}){
  if(!session?.user) throw new Error("سجّل الدخول أولاً");
  if(currentRole!=="admin") throw new Error("هذه الميزة مخصصة للمالك أو المطور فقط");
  const cleanTitle=String(title||"").trim();
  const cleanBody=String(body||"").trim();
  const cleanUrl=String(url||"").trim();
  if(cleanTitle.length<3||cleanTitle.length>100) throw new Error("عنوان الإشعار يجب أن يكون بين 3 و100 حرف");
  if(cleanBody.length<3||cleanBody.length>1000) throw new Error("نص الإشعار يجب أن يكون بين 3 و1000 حرف");
  if(cleanUrl){
    let parsed;
    try{parsed=new URL(cleanUrl);}catch(e){throw new Error("الرابط غير صحيح");}
    if(!["https:","http:"].includes(parsed.protocol)) throw new Error("استخدم رابط HTTPS أو HTTP");
  }
  const {data,error}=await sb.rpc("admin_send_announcement",{
    p_title:cleanTitle,
    p_body:cleanBody,
    p_target_url:cleanUrl||null
  });
  if(error) fail(error);
  await loadAnnouncements();
  notify("تم نشر الإعلان داخل التطبيق لجميع المستخدمين.");
  return data;
}

// ========================================
// تحديث بيانات التطبيق
// ========================================

async function refresh(){
  if(!sb || !session?.user) return;

  const uid=session.user.id;

  const [
    taskRes,
    ownedTaskRes,
    walletRes,
    txRes,
    reviewRes,
    profileRes,
    contactRes,
    myCompletionRes,
    promoRes,
    promoReviewRes,
    promoMyCompletionRes
  ]=await Promise.all([
    sb.rpc("get_available_tasks"),

    sb.from("tasks")
      .select("*,owner:profiles!tasks_owner_id_fkey(handle,display_name,avatar_url)")
      .eq("owner_id",uid)
      .order("created_at",{ascending:false}),

    sb.from("wallets")
      .select("balance,earned")
      .eq("user_id",uid)
      .single(),

    sb.from("wallet_transactions")
      .select("amount,reason,created_at")
      .eq("user_id",uid)
      .order("created_at",{ascending:false})
      .limit(40),

    sb.from("task_completions")
      .select("id,task_id,worker_id,status,note,created_at,worker:profiles!task_completions_worker_id_fkey(handle,display_name),task:tasks!inner(id,owner_id,task_type,target_handle,reward_per_completion)")
      .eq("status","pending"),

    sb.from("profiles")
      .select("handle,display_name,role")
      .eq("id",uid)
      .maybeSingle(),

    sb.from("user_contact_info")
      .select("phone")
      .eq("user_id",uid)
      .maybeSingle(),

    sb.from("task_completions")
      .select("id,task_id,status,note,created_at,task:tasks!inner(task_type,target_handle,reward_per_completion)")
      .eq("worker_id",uid)
      .order("created_at",{ascending:false})
      .limit(30),

    sb.from("owner_promo_tasks")
      .select("id,task_type,target_handle,target_url,reward,active,created_by,created_at")
      .order("created_at",{ascending:false})
      .limit(1),

    sb.from("owner_promo_completions")
      .select("id,promo_task_id,worker_id,status,proof,created_at,promo:owner_promo_tasks!inner(created_by,target_handle,task_type,reward)")
      .eq("status","pending"),

    sb.from("owner_promo_completions")
      .select("id,promo_task_id,status,proof,created_at,promo:owner_promo_tasks!inner(task_type,target_handle,reward)")
      .eq("worker_id",uid)
      .order("created_at",{ascending:false})
      .limit(30)
  ]);

  for(const [label,result] of [
    ["المهام المتاحة",taskRes],
    ["طلباتك المنشورة",ownedTaskRes],
    ["المحفظة",walletRes],
    ["سجل العمليات",txRes],
    ["طلبات المراجعة",reviewRes],
    ["الملف الشخصي",profileRes],
    ["رقم الهاتف",contactRes],
    ["إنجازاتي",myCompletionRes],
    ["المهمة الترويجية",promoRes],
    ["مراجعات المهمة الترويجية",promoReviewRes],
    ["إنجازاتي الترويجية",promoMyCompletionRes]
  ]){
    if(result.error){
      throw new Error("تعذر تحميل "+label+": "+result.error.message);
    }
  }

  const visibleTasks=(taskRes.data||[]).map(mapTask);

  cloudTasks=visibleTasks.filter(t=>t.status==="open");
  ownedTasks=(ownedTaskRes.data||[]).map(mapTask);

  if(walletRes.data) currentWallet=walletRes.data;

  currentTransactions=txRes.data||[];

  pendingReviews=(reviewRes.data||[])
    .filter(x=>x.task?.owner_id===uid);

  myCompletions=myCompletionRes.data||[];
  myPromoCompletions=promoMyCompletionRes.data||[];

  if(profileRes.data){
    currentRole=profileRes.data.role||"user";

    const name=$("profileName");
    const handle=$("profileHandle");

    if(name) name.value=profileRes.data.display_name||"";
    if(handle) handle.value=profileRes.data.handle||"";
  }
  currentProfilePhone=contactRes.data?.phone||"";
  const phoneInput=$("profilePhone");
  if(phoneInput) phoneInput.value=currentProfilePhone;

  ownerPromo=(promoRes.data||[]).find(x=>x.active)||
    ((currentRole==="admin")?(promoRes.data||[])[0]||null:null);

  promoReviews=(promoReviewRes.data||[])
    .filter(x=>x.promo?.created_by===uid);

  const coins=currentWallet?.balance ?? 0;
  const earned=currentWallet?.earned ?? 0;

  ["coins","walletCoins"].forEach(id=>{
    if($(id)) $(id).textContent=coins;
  });

  if($("earnedCoins")) $("earnedCoins").textContent=earned;

  if($("doneCount")){
    $("doneCount").textContent=currentTransactions.filter(x=>x.amount>0).length;
  }

  if($("walletDone")){
    $("walletDone").textContent=currentTransactions.filter(x=>x.amount>0).length;
  }

  if($("history")){
    $("history").innerHTML=currentTransactions.map(x=>`
      <div class="history">
        <span>
          ${safe(x.reason)}
          <small class="tiny" style="display:block">
            ${new Date(x.created_at).toLocaleString("ar")}
          </small>
        </span>
        <b class="${x.amount>=0?"plus":"minus"}">
          ${x.amount>0?"+":""}${x.amount}
        </b>
      </div>
    `).join("") || '<div class="empty">لا توجد عمليات بعد</div>';
  }

  renderReviews();
  renderOwnedTasks();
  renderMyCompletions();

  await renderAdmin();

  try{ await loadAnnouncements(); }catch(e){ console.warn('Announcements are not available yet:',e.message); }

  try{
    await refreshDailyReward();
  }catch(e){
    console.error("Daily reward status error:",e);
    status("تعذر تحميل حالة المكافأة اليومية: "+e.message,true);
  }

  if(typeof window.render==="function") window.render();
}

// ========================================
// عرض طلبات مراجعة المهام
// ========================================

function renderReviews(){
  const el=$("pendingReviews");
  if(!el) return;

  if(!session?.user){
    el.textContent="سجّل الدخول لعرض طلبات اعتماد المهام.";
    return;
  }

  if(!pendingReviews.length){
    el.textContent="لا توجد طلبات اعتماد معلّقة لطلباتك.";
    return;
  }

  el.innerHTML=pendingReviews.map(x=>`
    <div class="panel" style="margin:9px 0;padding:11px">
      <b>${safe(x.worker?.display_name||x.worker?.handle||"مستخدم")}</b>
      <div class="tiny">
        @${safe(x.worker?.handle||"")} •
        ${safe(x.task?.target_handle||"")} •
        ${safe(x.task?.task_type||"")}
      </div>
      <div class="tiny" style="margin-top:6px">
        إثبات المشارك: ${safe(x.note||"لم يرفق وصفاً")}
      </div>
      <div class="actions">
        <button class="btn success" onclick="window.WB.review('${x.id}',true)">
          اعتماد وإضافة العملات
        </button>
        <button class="btn secondary" onclick="window.WB.review('${x.id}',false)">
          رفض
        </button>
      </div>
    </div>
  `).join("");
}

function renderOwnedTasks(){
  const el=$("myCloudOrders");
  if(!el) return;

  if(!session?.user){
    el.textContent="سجّل الدخول لعرض طلباتك.";
    return;
  }

  // اعرض كل الطلبات الجارية، وإن لم توجد فاعرض آخر طلب مكتمل فقط.
  // بهذا لا تتراكم الطلبات المكتملة، ويختفي المكتمل عند نشر طلب جديد.
  const sorted=[...ownedTasks].sort((a,b)=>(b.created||0)-(a.created||0));
  const active=sorted.filter(t=>["open","paused"].includes(t.status));
  const latestCompleted=sorted.find(t=>t.status==="completed");
  const visible=active.length?active:(latestCompleted?[latestCompleted]:[]);

  if(!visible.length){
    el.innerHTML='<div class="empty">لا توجد طلبات جارية حالياً.</div>';
    return;
  }

  const labels={open:"جارٍ التنفيذ",paused:"متوقف مؤقتاً",completed:"مكتمل"};
  const typeLabels={follow:"متابعين",like:"إعجابات",comment:"تعليقات"};

  el.innerHTML=visible.map(t=>{
    const requested=Math.max(0,Number(t.requestedQty)||0);
    const remaining=Math.max(0,Number(t.qty)||0);
    const done=Math.min(requested,Math.max(0,requested-remaining));
    const percent=requested?Math.min(100,Math.round(done/requested*100)):(t.status==="completed"?100:0);
    const completed=t.status==="completed";
    const canCancel=["open","paused"].includes(t.status);
    const statusClass=completed?"completed":t.status==="paused"?"paused":"";
    const target=String(t.targetHandle||"").replace(/^@/,"");

    return `
      <article class="owned-order-card">
        <div class="owned-order-top">
          <div class="owned-order-title">${typeLabels[t.type]||"طلب"} • @${safe(target)}</div>
          <span class="owned-order-status ${statusClass}">${labels[t.status]||safe(t.status)}</span>
        </div>
        <div class="owned-order-meta">
          <span>الإنجاز</span>
          <b>${done} / ${requested}</b>
        </div>
        <div class="owned-order-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="نسبة إنجاز الطلب">
          <div class="owned-order-progress-fill" style="width:${percent}%"></div>
        </div>
        <div class="owned-order-foot">
          <span>${completed?"اكتمل الطلب بالكامل":"متبقي "+remaining+" من "+requested}</span>
          <b>${percent}%</b>
        </div>
        ${canCancel?`
          <div class="owned-order-actions">
            <button class="btn secondary" style="padding:7px 10px"
              onclick="window.WB.cancelTask('${t.id}')">
              إلغاء واسترداد
            </button>
          </div>
        `:""}
      </article>
    `;
  }).join("");
}

function renderMyCompletions(){
  const el=$("myCompletions");
  if(!el)return;
  if(!session?.user){el.textContent="سجّل الدخول لعرض إنجازاتك.";return;}
  const entries=[
    ...myCompletions.map(x=>({...x,task:x.task,note:x.note,kind:"task"})),
    ...myPromoCompletions.map(x=>({...x,
      task:{task_type:x.promo?.task_type,target_handle:x.promo?.target_handle,reward_per_completion:x.promo?.reward},
      note:x.proof,kind:"promo"
    }))
  ].sort((a,b)=>new Date(b.created_at)-new Date(a.created_at));
  if(!entries.length){el.textContent="لم تسجل إنجازات بعد.";return;}
  const labels={pending:"بانتظار المراجعة",approved:"مكتمل — تمت إضافة المكافأة",rejected:"مرفوض"};
  el.innerHTML=entries.map(x=>`
    <div class="history">
      <span>
        <b>${safe(x.kind==="promo"?"مهمة المالك":"مهمة")} • ${safe(x.task?.task_type||"مهمة")} @${safe(x.task?.target_handle||"")}</b>
        <small class="tiny" style="display:block">${labels[x.status]||x.status}</small>
        ${x.note?`<small class="tiny" style="display:block">التفاصيل: ${safe(x.note)}</small>`:""}
      </span>
      <b>${x.status==="approved"?"+"+safe(x.task?.reward_per_completion||0)+" 🪙":""}</b>
    </div>
  `).join("");
}
// ========================================
// لوحة الإدارة
// ========================================

function renderAdminUserList(){
  const el=$("adminUsers");
  if(!el)return;
  const query=String($("adminUserSearch")?.value||"").trim().toLowerCase();
  const filtered=adminUsersCache.filter(user=>{
    const haystack=[user.display_name,user.handle,user.user_id,user.role].join(" ").toLowerCase();
    return !query||haystack.includes(query);
  });
  const count=$("adminUsersCount");
  if(count)count.textContent=filtered.length+" مستخدم";
  const visible=filtered.slice(0,adminUsersVisible);
  el.innerHTML=visible.length?visible.map(u=>`
    <div class="history" style="align-items:flex-start;gap:10px">
      <span><b>${safe(u.display_name||u.handle)}</b>
        <small class="tiny" style="display:block">@${safe(u.handle)} • ${safe(u.role)} • الرصيد: ${u.balance} • المكتسب: ${u.earned}</small>
      </span>
      <button class="btn secondary" style="padding:7px 9px" onclick="window.WB.adminPrompt('${u.user_id}','${safe(u.handle)}')">تعديل الرصيد</button>
    </div>
  `).join(""):'<div class="empty">لا توجد حسابات مطابقة للبحث.</div>';
  const more=$("adminUsersMore");
  if(more){more.hidden=filtered.length<=adminUsersVisible;more.textContent="عرض المزيد ("+(filtered.length-adminUsersVisible)+")";}
}

async function renderAdmin(){
  const panel=$("adminPanel");
  const el=$("adminUsers");
  if(!panel||!el)return;
  panel.hidden=currentRole!=="admin";
  if(currentRole!=="admin")return;
  el.textContent="جارٍ تحميل المستخدمين…";
  const {data,error}=await sb.rpc("admin_list_users");
  if(error){el.textContent="تعذر تحميل قائمة المستخدمين: "+error.message;return;}
  adminUsersCache=data||[];
  adminUsersVisible=30;
  renderAdminUserList();
  const promoStatus=$("promoStatus");
  if(promoStatus){
    promoStatus.textContent=ownerPromo
      ?(ownerPromo.active?`مفعّلة: ${ownerPromo.task_type} @${ownerPromo.target_handle} • ${ownerPromo.reward} عملات`:`متوقفة: @${ownerPromo.target_handle}`)
      :"لا توجد مهمة ترويجية نشطة.";
  }
  const pt=$("promoType"),ph=$("promoHandle"),pu=$("promoUrl"),pr=$("promoReward"),pa=$("promoActive");
  if(ownerPromo){
    if(pt)pt.value=ownerPromo.task_type;
    if(ph)ph.value=ownerPromo.target_handle;
    if(pu)pu.value=ownerPromo.target_url||"";
    if(pr)pr.value=ownerPromo.reward;
    if(pa)pa.checked=ownerPromo.active;
  }
  const promoReviewEl=$("promoReviews");
  if(promoReviewEl){
    promoReviewEl.innerHTML=promoReviews.length?promoReviews.map(x=>`
      <div class="history">
        <span><b>@${safe(x.promo?.target_handle||"")}</b><small class="tiny" style="display:block">${safe(x.proof)}</small></span>
        <span><button class="btn success" onclick="window.WB.reviewPromo('${x.id}',true)">اعتماد</button>
        <button class="btn secondary" onclick="window.WB.reviewPromo('${x.id}',false)">رفض</button></span>
      </div>
    `).join(""):'<div class="tiny">لا توجد إنجازات ترويجية بانتظار المراجعة.</div>';
  }
}

async function adminAdjustWallet(userId,amount,reason){
  if(!session?.user || currentRole!=="admin"){
    throw new Error("ليس لديك صلاحية الإدارة");
  }

  const numericAmount=Number(amount);
  const cleanReason=String(reason||"").trim();

  if(!Number.isSafeInteger(numericAmount) || numericAmount===0){
    throw new Error("مقدار تعديل الرصيد يجب أن يكون رقماً صحيحاً غير صفري");
  }

  if(!cleanReason){
    throw new Error("أدخل سبب تعديل الرصيد");
  }

  if(!userId){
    throw new Error("معرّف المستخدم غير صحيح");
  }

  const {data,error}=await sb.rpc("admin_adjust_wallet",{
    p_user_id:userId,
    p_amount:numericAmount,
    p_reason:cleanReason
  });

  if(error) fail(error);

  await refresh();

  notify("تم تعديل الرصيد بنجاح.");

  return data;
}

function adminPrompt(userId,handle){
  const raw=prompt(
    "أدخل مقدار التعديل لحساب @"+handle+" (موجب للإضافة وسالب للخصم):"
  );

  if(raw===null) return;

  const amount=Number(raw);

  if(!Number.isSafeInteger(amount)||amount===0){
    notify("أدخل رقماً صحيحاً غير صفري");
    return;
  }

  const reason=prompt("سبب تعديل الرصيد:");

  if(reason===null) return;

  adminAdjustWallet(userId,amount,reason.trim())
    .catch(e=>notify(e.message));
}

// ========================================
// الاتصال اللحظي
// ========================================

function setupRealtime(){
  if(!sb || !session?.user) return;

  if(channel) sb.removeChannel(channel);

  channel=sb.channel("wb-live-"+session.user.id)
    .on("postgres_changes",{
      event:"*",
      schema:"public",
      table:"tasks"
    },()=>refresh().catch(e=>status(e.message,true)))

    .on("postgres_changes",{
      event:"*",
      schema:"public",
      table:"task_completions"
    },()=>refresh().catch(e=>status(e.message,true)))

    .on("postgres_changes",{
      event:"*",
      schema:"public",
      table:"wallets",
      filter:`user_id=eq.${session.user.id}`
    },()=>refresh().catch(e=>status(e.message,true)))

    .on("postgres_changes",{
      event:"INSERT",
      schema:"public",
      table:"app_announcements"
    },payload=>{
      loadAnnouncements().catch(e=>console.warn(e));
      const a=payload.new||{};
      if(a.title && typeof window.showWateenoNotification==="function"){
        window.showWateenoNotification(a.title,a.body||"",a.target_url||"");
      }
    })

    .subscribe();
}

// ========================================
// الاتصال بـ Supabase
// ========================================

async function connect(url,key){
  if(typeof createClient!=="function"){
    throw new Error("تعذر تحميل مكتبة Supabase. تحقق من اتصال الإنترنت ثم أعد تحميل الصفحة.");
  }

  if(!url || !key){
    throw new Error("أدخل رابط Supabase والمفتاح العام");
  }

  let parsed;

  try{
    parsed=new URL(url);
  }catch{
    throw new Error("رابط Supabase غير صحيح");
  }

  if(parsed.protocol!=="https:"){
    throw new Error("يجب استخدام رابط HTTPS الآمن");
  }

  if(key.startsWith("sb_secret_")){
    throw new Error("هذا مفتاح سري. استخدم مفتاح anon أو publishable فقط، ولا تضع service_role هنا.");
  }

  if(key.split(".").length===3){
    try{
      const payload=JSON.parse(
        atob(key.split(".")[1].replace(/-/g,"+").replace(/_/g,"/"))
      );

      if(payload.role==="service_role"){
        throw new Error("هذا مفتاح service_role السري. استخدم anon فقط.");
      }
    }catch(e){
      if(String(e.message||"").includes("service_role")) throw e;
    }
  }

  if(!key.startsWith("sb_publishable_") && key.length<30){
    throw new Error("المفتاح العام غير مكتمل؛ استخدم anon أو publishable فقط");
  }

  if(channel && sb){
    await sb.removeChannel(channel);
    channel=null;
  }

  if(authSubscription){
    authSubscription.unsubscribe();
    authSubscription=null;
  }

  sb=createClient(parsed.origin,key,{
    auth:{
      persistSession:true,
      autoRefreshToken:true,
      detectSessionInUrl:true
    }
  });

  const {data,error}=await sb.auth.getSession();

  if(error) fail(error);

  session=data.session;

  const {data:{subscription}}=sb.auth.onAuthStateChange(
    (_event,newSession)=>{
      session=newSession;

      if(session && isEmailVerified(session.user)){
        setupRealtime();

        setTimeout(()=>{
          refresh().catch(e=>status(e.message,true));
        },0);

        if(window.setWateenoAuth) window.setWateenoAuth(true);
      }else if(session){
        if(window.setWateenoAuth) window.setWateenoAuth(false);
        status("حسابك لم يؤكد البريد الإلكتروني بعد. افتح رسالة التأكيد ثم سجّل الدخول.",true);
      }else{
        cloudTasks=[];
        ownedTasks=[];
        currentWallet=null;
        currentProfilePhone="";
        currentTransactions=[];
        pendingReviews=[];
        myCompletions=[];
        rewardCoupons=[];
        purchaseRequests=[];
        currentRole="user";
        ownerPromo=null;
        promoReviews=[];

        dailyRewardState={
          last_claim_at:null,
          next_claim_at:null,
          can_claim:true
        };

        phoneVerificationState={
          phone:null,
          verified:false,
          pending:false
        };

        if(channel){
          sb.removeChannel(channel);
          channel=null;
        }

        if(window.setWateenoAuth){
          window.setWateenoAuth(false);
        }

        if(typeof window.renderDailyReward==="function"){
          window.renderDailyReward(null);
        }

        renderReviews();

        if(typeof window.render==="function"){
          window.render();
        }
      }
    }
  );

  authSubscription=subscription;

  status(
    session && isEmailVerified(session.user)
      ?"متصل — تم استعادة جلسة المستخدم"
      :session
        ?"البريد الإلكتروني غير مؤكد. افتح رسالة التأكيد أولاً."
        :"متصل — سجّل الدخول"
  );

  if(session && isEmailVerified(session.user)){
    setupRealtime();
    await refresh();

    if(window.setWateenoAuth){
      window.setWateenoAuth(true);
    }
  }else if(window.setWateenoAuth){
    window.setWateenoAuth(false);
  }

  return true;
}

// ========================================
// إنشاء حساب وتسجيل دخول
// ========================================

async function signUp(email,password,handle){
  if(!sb) throw new Error("اربط Supabase أولاً");

  const cleanEmail=validateEmail(email);
  const clean=String(handle||"")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g,"")
    .slice(0,24);

  if(password.length<8 || clean.length<3){
    throw new Error("أدخل كلمة مرور من 8 أحرف على الأقل واسم مستخدم من 3 أحرف");
  }

  const {data,error}=await sb.auth.signUp({
    email:cleanEmail,
    password,
    options:{
      emailRedirectTo:window.location.origin+window.location.pathname,
      data:{
        handle:clean,
        display_name:String(handle||"").trim()
      }
    }
  });

  if(error) fail(error);

  session=data.session;

  if(session && isEmailVerified(session.user)){
    setupRealtime();
    await refresh();
    status("تم إنشاء الحساب وتأكيد البريد الإلكتروني");
    if(window.setWateenoAuth) window.setWateenoAuth(true);
  }else{
    if(window.setWateenoAuth) window.setWateenoAuth(false);
    status("تم إنشاء الحساب. افتح رسالة تأكيد البريد الإلكتروني ثم سجّل الدخول.");
    notify("أرسلنا رابط تأكيد إلى بريدك. استخدم بريداً حقيقياً ويمكنك فتح رسائله، ولن تتمكن من الدخول قبل تأكيده.");
  }
}

async function signIn(email,password){
  if(!sb) throw new Error("اربط Supabase أولاً");

  const cleanEmail=validateEmail(email);
  if(!password) throw new Error("أدخل كلمة المرور");

  const {data,error}=await sb.auth.signInWithPassword({
    email:cleanEmail,
    password
  });

  if(error){
    const message=String(error.message||"").toLowerCase();
    if(message.includes("email not confirmed")){
      throw new Error("يجب تأكيد بريدك الإلكتروني أولاً. افتح رسالة التأكيد ثم حاول تسجيل الدخول.");
    }
    if(message.includes("invalid login credentials") || message.includes("invalid_credentials")){
      // Supabase intentionally uses one response for unknown email and wrong password.
      throw new Error("تعذر تسجيل الدخول. تحقق من البريد الإلكتروني وكلمة المرور ثم حاول مرة أخرى.");
    }
    fail(error);
  }

  if(!isEmailVerified(data.user)){
    await sb.auth.signOut();
    session=null;
    if(window.setWateenoAuth) window.setWateenoAuth(false);
    throw new Error("لم يتم تأكيد البريد الإلكتروني بعد. أرسلنا لك رابط التأكيد؛ افتحه ثم سجّل الدخول.");
  }

  session=data.session;
  setupRealtime();
  await refresh();
  status("تم تسجيل الدخول بعد تأكيد البريد الإلكتروني");

  if(window.setWateenoAuth) window.setWateenoAuth(true);
}

async function requestPasswordReset(email){
  if(!sb) throw new Error("اربط Supabase أولاً");
  const cleanEmail=validateEmail(email);

  const {error}=await sb.auth.resetPasswordForEmail(cleanEmail,{
    redirectTo:window.location.origin+window.location.pathname
  });

  if(error) fail(error);
  notify("إذا كان البريد مسجلاً، فستصلك رسالة تحتوي على رابط إعادة تعيين كلمة المرور.");
  return true;
}

async function updateAccountPassword(password){
  if(!sb || !session?.user) throw new Error("افتح رابط استعادة كلمة المرور من بريدك أولاً");
  if(String(password||"").length<8) throw new Error("كلمة المرور الجديدة يجب ألا تقل عن 8 أحرف");

  const {error}=await sb.auth.updateUser({password:String(password)});
  if(error) fail(error);

  notify("تم تحديث كلمة المرور بنجاح.");
  return true;
}

async function signOut(){
  if(!sb) return;

  const {error}=await sb.auth.signOut();

  if(error) fail(error);

  session=null;
  cloudTasks=[];
  ownedTasks=[];
  currentWallet=null;
  currentTransactions=[];
  pendingReviews=[];
  myCompletions=[];
  rewardCoupons=[];
  purchaseRequests=[];
  currentRole="user";
  ownerPromo=null;
  promoReviews=[];

  dailyRewardState={
    last_claim_at:null,
    next_claim_at:null,
    can_claim:true
  };

  phoneVerificationState={
    phone:null,
    verified:false,
    pending:false
  };

  if(channel){
    await sb.removeChannel(channel);
    channel=null;
  }

  status("تم تسجيل الخروج");

  if(window.setWateenoAuth){
    window.setWateenoAuth(false);
  }

  if(typeof window.renderDailyReward==="function"){
    window.renderDailyReward(null);
  }

  renderReviews();

  if(typeof window.render==="function"){
    window.render();
  }
}

// ========================================
// نظام المهام الحالي
// ========================================

async function createTask({type,owner,url,image,qty,reward}){
  if(!session) throw new Error("سجّل الدخول أولاً");

  const {data,error}=await sb.rpc("create_task",{
    p_task_type:type,
    p_target_handle:owner,
    p_target_url:url,
    p_preview_image_url:image||null,
    p_requested_count:qty,
    p_reward_per_completion:reward
  });

  if(error) fail(error);

  await refresh();

  return data;
}

async function claimTask(taskId,returnNote="عاد المستخدم من رابط المهمة"){
  if(!session) throw new Error("سجّل الدخول أولاً");
  const {data,error}=await sb.rpc("claim_task_auto_reward",{
    p_task_id:taskId,
    p_return_note:returnNote
  });
  if(error) fail(error);
  await refresh();
  return data;
}

async function review(completionId,approve){
  const {data,error}=await sb.rpc("review_completion",{
    p_completion_id:completionId,
    p_approve:approve
  });

  if(error) fail(error);

  await refresh();

  notify(
    approve
      ?"تم اعتماد الإنجاز وإضافة المكافأة"
      :"تم رفض طلب الإنجاز"
  );

  return data;
}

async function cancelTask(taskId){
  const {data,error}=await sb.rpc("cancel_task",{
    p_task_id:taskId
  });

  if(error) fail(error);

  await refresh();

  notify(`تم إلغاء الطلب واسترداد ${data||0} عملة`);

  return data;
}

// ========================================
// المهمة الترويجية الحالية
// ========================================

async function saveOwnerPromo({type,handle,url,reward,active}){
  const {data,error}=await sb.rpc("admin_save_owner_promo",{
    p_task_type:type,
    p_target_handle:handle,
    p_target_url:url||null,
    p_reward:reward,
    p_active:active
  });

  if(error) fail(error);

  await refresh();

  return data;
}

async function deleteOwnerPromo(){
  const {error}=await sb.rpc("admin_delete_owner_promo");

  if(error) fail(error);

  ownerPromo=null;

  await refresh();
}

async function claimPromo(id,returnNote="عاد المستخدم من رابط المهمة الترويجية"){
  const {error}=await sb.rpc("claim_owner_promo_auto_reward",{
    p_promo_task_id:id,
    p_return_note:returnNote
  });
  if(error) fail(error);
  await refresh();
}

async function reviewPromo(id,approve){
  const {error}=await sb.rpc("review_owner_promo_completion",{
    p_completion_id:id,
    p_approve:approve
  });

  if(error) fail(error);

  await refresh();

  notify(
    approve
      ?"تم اعتماد المهمة الترويجية وإضافة المكافأة"
      :"تم رفض الإنجاز الترويجي"
  );
}

// ========================================
// الملف الشخصي
// ========================================

async function updateProfile(name,handle,phone=""){
  if(!session) throw new Error("سجّل الدخول أولاً");
  const clean=handle.toLowerCase().replace(/[^a-z0-9_]/g,"").slice(0,24);
  if(clean.length<3) throw new Error("اسم المستخدم يجب أن يتكون من 3 أحرف على الأقل باستخدام أحرف إنجليزية أو أرقام أو _");
  if(!name || name.length>60) throw new Error("اسم العرض مطلوب ولا يتجاوز 60 حرفاً");
  const cleanPhone=String(phone||"").trim().replace(/[\s()-]/g,"");
  if(cleanPhone && !/^\+[1-9]\d{7,14}$/.test(cleanPhone)) throw new Error("أدخل رقم الهاتف بالصيغة الدولية، مثال: +9677XXXXXXXX");
  const {error}=await sb.from("profiles").update({display_name:name,handle:clean}).eq("id",session.user.id);
  if(error) fail(error);
  const {error:phoneError}=await sb.rpc("save_contact_phone",{p_phone:cleanPhone||null});
  if(phoneError) fail(phoneError);
  currentProfilePhone=cleanPhone;
  await refresh();
}
// ========================================
// رفع الصور
// ========================================

async function uploadMedia(file){
  if(!session) throw new Error("سجّل الدخول أولاً");

  if(!file || file.size>5*1024*1024){
    throw new Error("حجم الصورة يجب ألا يتجاوز 5 ميغابايت");
  }

  if(!/^image\/(jpeg|png|webp)$/.test(file.type)){
    throw new Error("الصيغ المسموحة: JPG وPNG وWEBP");
  }

  const ext=file.type.split("/")[1];
  const path=`${session.user.id}/${crypto.randomUUID()}.${ext}`;

  const {error}=await sb.storage.from("task-media").upload(path,file,{
    upsert:false,
    contentType:file.type
  });

  if(error) fail(error);

  const {data}=sb.storage.from("task-media").getPublicUrl(path);

  return data.publicUrl;
}

// ========================================
// واجهة وظائف التطبيق
// ========================================

window.WB={
  connect,
  signUp,
  signIn,
  signOut,

  createTask,
  claimTask,
  review,
  cancelTask,

  updateProfile,
  uploadMedia,
  refresh,

  adminAdjustWallet,
  adminPrompt,

  saveOwnerPromo,
  deleteOwnerPromo,
  claimPromo,
  reviewPromo,

  // المكافأة اليومية
  claimDailyReward,
  refreshDailyReward,
  getDailyRewardStatus:()=>dailyRewardState,

  // تأكيد البريد واستعادة كلمة المرور
  resendEmailVerification,
  requestPasswordReset,
  updateAccountPassword,
  isEmailVerified:()=>isEmailVerified(),

  // الإعلانات العامة
  loadAnnouncements,
  sendAnnouncement,
  getAnnouncements:()=>appAnnouncements,

  // القسائم
  createRewardCoupon,
  redeemRewardCoupon,
  loadRewardCoupons,
  getRewardCoupons:()=>rewardCoupons,

  // الباقات وطلبات الشحن
  getPackages,
  submitPurchaseRequest,
  loadPurchaseRequests,
  reviewPurchaseRequest,
  getPurchaseRequests:()=>purchaseRequests,

  isCloudReady:()=>!!sb,
  isSignedIn:()=>!!session?.user,

  getTasks:()=>cloudTasks,
  getTask:(id)=>cloudTasks.find(t=>t.id===id),
  getOwnerPromo:()=>ownerPromo,
  getMyPromoCompletions:()=>myPromoCompletions,

  getWallet:()=>currentWallet||{balance:0,earned:0},
  getTransactions:()=>currentTransactions,
  getOwnedTasks:()=>ownedTasks,
  getMyCompletions:()=>myCompletions,

  getUser:()=>session?.user||null,
  getRole:()=>currentRole
};

// ========================================
// أحداث الأزرار
// ========================================

window.addEventListener("DOMContentLoaded",()=>{
  $("adminRefresh")?.addEventListener("click",()=>{
    renderAdmin().catch(e=>notify(e.message));
  });
  $("adminUserSearch")?.addEventListener("input",()=>{
    adminUsersVisible=30;
    renderAdminUserList();
  });
  $("adminUsersMore")?.addEventListener("click",()=>{
    adminUsersVisible+=30;
    renderAdminUserList();
  });

  // حفظ المهمة الترويجية
  $("savePromo")?.addEventListener("click",async()=>{
    try{
      const type=$("promoType").value;
      const handle=$("promoHandle").value.trim().replace(/^@/,"");
      const url=$("promoUrl").value.trim();

      if(!handle) throw new Error("أدخل اسم الحساب المستهدف");

      if(type!=="follow"&&!url){
        throw new Error("أدخل رابط المنشور");
      }

      await saveOwnerPromo({
        type,
        handle,
        url,
        reward:10,
        active:$("promoActive").checked
      });

      notify("تم حفظ إعدادات المهمة الترويجية");
    }catch(e){
      notify(e.message);
    }
  });

  $("pausePromo")?.addEventListener("click",async()=>{
    try{
      if(!ownerPromo){
        throw new Error("لا توجد مهمة لإيقافها");
      }

      await saveOwnerPromo({
        type:ownerPromo.task_type,
        handle:ownerPromo.target_handle,
        url:ownerPromo.target_url,
        reward:ownerPromo.reward,
        active:false
      });

      notify("تم إيقاف المهمة الترويجية");
    }catch(e){
      notify(e.message);
    }
  });

  $("deletePromo")?.addEventListener("click",async()=>{
    try{
      if(!confirm("حذف المهمة الترويجية؟")) return;

      await deleteOwnerPromo();

      notify("تم حذف المهمة الترويجية");
    }catch(e){
      notify(e.message);
    }
  });

  // إنشاء الحساب
  $("signUpBtn")?.addEventListener("click",async()=>{
    setAuthFeedback();
    setAuthBusy("signUpBtn",true,"جارٍ إنشاء الحساب...");
    try{
      await signUp(
        $("authEmail").value.trim(),
        $("authPassword").value,
        $("authHandle").value.trim()
      );
      setAuthFeedback("تم إرسال طلب إنشاء الحساب. اتبع التعليمات التي وصلتك إلى بريدك الإلكتروني.","success");
      notify("تم إرسال طلب إنشاء الحساب");
    }catch(e){
      setAuthFeedback(e.message,"error");
      notify(e.message);
    }finally{
      setAuthBusy("signUpBtn",false);
    }
  });

  // تسجيل الدخول
  $("signInBtn")?.addEventListener("click",async()=>{
    setAuthFeedback();
    setAuthBusy("signInBtn",true,"جارٍ التحقق...");
    try{
      await signIn(
        $("authEmail").value.trim(),
        $("authPassword").value
      );
      setAuthFeedback("تم تسجيل الدخول بنجاح.","success");
      notify("تم تسجيل الدخول");
    }catch(e){
      setAuthFeedback(e.message,"error");
      notify(e.message);
    }finally{
      setAuthBusy("signInBtn",false);
    }
  });

  // تسجيل الخروج
  $("signOutBtn")?.addEventListener("click",async()=>{
    try{
      await signOut();

      notify("تم تسجيل الخروج");
    }catch(e){
      notify(e.message);
    }
  });

  // إعادة إرسال تأكيد البريد الإلكتروني
  // إعادة إرسال تأكيد البريد
  $("resendEmailCodeBtn")?.addEventListener("click",async()=>{
    setAuthFeedback();
    setAuthBusy("resendEmailCodeBtn",true,"جارٍ الإرسال...");
    try{
      await resendEmailVerification($("authEmail")?.value);
      setAuthFeedback("إذا كان البريد صالحاً وينتظر التأكيد، فسيصلك رابط جديد. تحقق من بريدك.","success");
    }catch(e){
      setAuthFeedback(e.message,"error");
      notify(e.message);
    }finally{
      setAuthBusy("resendEmailCodeBtn",false);
    }
  });

  $("forgotPasswordBtn")?.addEventListener("click",async()=>{
    setAuthFeedback();
    setAuthBusy("forgotPasswordBtn",true,"جارٍ الإرسال...");
    try{
      await requestPasswordReset($("authEmail")?.value);
      setAuthFeedback("إذا كان لهذا البريد حساب، فقد أرسلنا رابط استعادة كلمة المرور. تحقق من الوارد والرسائل غير المرغوب فيها.","success");
    }catch(e){
      setAuthFeedback(e.message,"error");
      notify(e.message);
    }finally{
      setAuthBusy("forgotPasswordBtn",false);
    }
  });

  $("saveNewPasswordBtn")?.addEventListener("click",async()=>{
    try{
      await updateAccountPassword($("newAccountPassword")?.value);
      $("newAccountPassword").value="";
    }catch(e){
      notify(e.message);
    }
  });

  // إنشاء قسيمة
  $("createRewardCouponBtn")?.addEventListener("click",async()=>{
    try{
      const amount=Number($("couponCoins")?.value);

      const result=await createRewardCoupon(amount);

      const output=$("createdCouponCode");

      if(output){
        if("value" in output){
          output.value=result.code;
        }
        output.textContent=result.code;
      }

      notify("تم إنشاء القسيمة. يمكنك نسخ الكود ونشره.");
    }catch(e){
      notify(e.message);
    }
  });

  // نسخ كود القسيمة
  $("copyRewardCouponBtn")?.addEventListener("click",async()=>{
    try{
      const code=$("createdCouponCode")?.value ||
        $("createdCouponCode")?.textContent;

      if(!code) throw new Error("لا يوجد كود لنسخه");

      if(navigator.clipboard?.writeText){
        await navigator.clipboard.writeText(code);
      }else{
        const temp=document.createElement("textarea");
        temp.value=code;
        document.body.appendChild(temp);
        temp.select();

        const copied=document.execCommand("copy");
        temp.remove();

        if(!copied) throw new Error("تعذر النسخ");
      }

      notify("تم نسخ كود القسيمة.");
    }catch(e){
      notify("تعذر النسخ تلقائياً. حدد الكود وانسخه يدوياً.");
    }
  });

  // استخدام قسيمة
  $("redeemRewardCouponBtn")?.addEventListener("click",async()=>{
    try{
      await redeemRewardCoupon($("rewardCouponInput")?.value);

      if($("rewardCouponInput")){
        $("rewardCouponInput").value="";
      }
    }catch(e){
      notify(e.message);
    }
  });

  // إرسال طلب شراء باقة
  $("submitPurchaseBtn")?.addEventListener("click",async()=>{
    try{
      await submitPurchaseRequest({
        coins:Number($("selectedPackageCoins")?.value),
        wallet:$("paymentWallet")?.value,
        transactionCode:$("transactionCode")?.value
      });
    }catch(e){
      notify(e.message);
    }
  });

  // تحديث طلبات الشحن
  $("refreshPurchaseRequestsBtn")?.addEventListener("click",async()=>{
    try{
      await loadPurchaseRequests();
    }catch(e){
      notify(e.message);
    }
  });

  // تحديث القسائم
  $("refreshRewardCouponsBtn")?.addEventListener("click",async()=>{
    try{
      await loadRewardCoupons();
    }catch(e){
      notify(e.message);
    }
  });

  // الاتصال التلقائي بالخادم
  if(APP_CONFIG.supabaseUrl && APP_CONFIG.supabaseAnonKey){
    connect(
      APP_CONFIG.supabaseUrl,
      APP_CONFIG.supabaseAnonKey
    ).catch(e=>{
      status("تعذر الاتصال: "+e.message,true);

      if(window.setWateenoAuth){
        window.setWateenoAuth(false);
      }
    });
  }else{
    status(
      "التطبيق قيد الإعداد. لم تُضف بيانات اتصال الخادم بعد.",
      true
    );
  }
});
