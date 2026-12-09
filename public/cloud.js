
const createClient = window.supabase?.createClient;

const APP_CONFIG = window.WB_CONFIG || {};
let sb = null, session = null, cloudTasks = [], channel = null, authSubscription = null;
let currentWallet = null, currentTransactions = [], pendingReviews = [], ownedTasks = [], myCompletions = [], currentRole = "user", ownerPromo = null, promoReviews = [];

// حالة المكافأة اليومية
let dailyRewardState = {
  last_claim_at: null,
  next_claim_at: null,
  can_claim: true
};

const $ = (id) => document.getElementById(id);
const status = (msg, bad=false) => {
  const el=$("cloudStatus") || $("gateStatus");
  if(el){el.textContent=msg;el.style.color=bad?"#fda4af":"#86efac";}
};
const fail = (e) => { throw new Error(e?.message || "حدث خطأ غير متوقع في الاتصال بالخادم"); };
const notify = (msg) => { if(typeof window.toast==="function") window.toast(msg); else alert(msg); };

function mapTask(t){
  const owner=t.owner || {};
  return {
    id:t.id, type:t.task_type, owner:owner.handle || t.target_handle, targetHandle:t.target_handle,
    display:owner.display_name || t.target_handle, avatar:t.preview_image_url || owner.avatar_url || "",
    url:t.target_url, image:t.preview_image_url || "", qty:t.remaining_count,
    requestedQty:t.requested_count, reward:t.reward_per_completion,
    created:new Date(t.created_at).getTime(), createdBy:t.owner_id,
    ownerId:t.owner_id, status:t.status, seed:false
  };
}

// جلب حالة المكافأة اليومية من Supabase
async function refreshDailyReward(){
  if(!sb || !session?.user){
    dailyRewardState = {
      last_claim_at: null,
      next_claim_at: null,
      can_claim: true
    };

    if(typeof window.renderDailyReward === "function"){
      window.renderDailyReward(null);
    }

    return dailyRewardState;
  }

  const {data,error}=await sb.rpc("get_daily_reward_status");

  if(error) fail(error);

  dailyRewardState = Array.isArray(data)
    ? (data[0] || dailyRewardState)
    : (data || dailyRewardState);

  if(typeof window.renderDailyReward === "function"){
    window.renderDailyReward(dailyRewardState);
  }

  return dailyRewardState;
}

// استلام المكافأة اليومية: 20 عملة كل 24 ساعة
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

async function refresh(){
  if(!sb || !session?.user) return;

  const uid=session.user.id;

  const [taskRes,walletRes,txRes,reviewRes,profileRes,myCompletionRes,promoRes,promoReviewRes]=await Promise.all([
    sb.from("tasks").select("*,owner:profiles!tasks_owner_id_fkey(handle,display_name,avatar_url)").order("created_at",{ascending:false}),
    sb.from("wallets").select("balance,earned").eq("user_id",uid).single(),
    sb.from("wallet_transactions").select("amount,reason,created_at").eq("user_id",uid).order("created_at",{ascending:false}).limit(40),
    sb.from("task_completions").select("id,task_id,worker_id,status,note,created_at,worker:profiles!task_completions_worker_id_fkey(handle,display_name),task:tasks!inner(id,owner_id,task_type,target_handle,reward_per_completion)").eq("status","pending"),
    sb.from("profiles").select("handle,display_name,role").eq("id",uid).maybeSingle(),
    sb.from("task_completions").select("id,status,note,created_at,task:tasks!inner(task_type,target_handle,reward_per_completion)").eq("worker_id",uid).order("created_at",{ascending:false}).limit(30),
    sb.from("owner_promo_tasks").select("id,task_type,target_handle,target_url,reward,active,created_by,created_at").order("created_at",{ascending:false}).limit(1),
    sb.from("owner_promo_completions").select("id,promo_task_id,worker_id,status,proof,created_at,promo:owner_promo_tasks!inner(created_by,target_handle,task_type,reward)").eq("status","pending")
  ]);

  for(const [label,result] of [["المهام",taskRes],["المحفظة",walletRes],["سجل العمليات",txRes],["طلبات المراجعة",reviewRes],["الملف الشخصي",profileRes],["إنجازاتي",myCompletionRes],["المهمة الترويجية",promoRes],["مراجعات المهمة الترويجية",promoReviewRes]]){
    if(result.error) throw new Error("تعذر تحميل "+label+": "+result.error.message);
  }

  const visibleTasks=(taskRes.data||[]).map(mapTask);
  cloudTasks=visibleTasks.filter(t=>t.status==="open");
  ownedTasks=visibleTasks.filter(t=>t.ownerId===uid);

  if(!walletRes.error && walletRes.data) currentWallet=walletRes.data;

  currentTransactions=txRes.data||[];
  pendingReviews=(reviewRes.data||[]).filter(x=>x.task?.owner_id===uid);
  myCompletions=myCompletionRes.data||[];

  if(profileRes.data){
    currentRole=profileRes.data.role||"user";
    const name=$("profileName"),handle=$("profileHandle");
    if(name)name.value=profileRes.data.display_name||"";
    if(handle)handle.value=profileRes.data.handle||"";
  }

  ownerPromo=(promoRes.data||[]).find(x=>x.active)||((currentRole==="admin")?(promoRes.data||[])[0]||null:null);
  promoReviews=(promoReviewRes.data||[]).filter(x=>x.promo?.created_by===uid);

  const coins=currentWallet?.balance ?? 0, earned=currentWallet?.earned ?? 0;

  ["coins","walletCoins"].forEach(id=>{if($(id))$(id).textContent=coins});

  if($("earnedCoins"))$("earnedCoins").textContent=earned;
  if($("doneCount"))$("doneCount").textContent=currentTransactions.filter(x=>x.amount>0).length;
  if($("walletDone"))$("walletDone").textContent=currentTransactions.filter(x=>x.amount>0).length;

  if($("history"))$("history").innerHTML=currentTransactions.map(x=>`<div class="history"><span>${safe(x.reason)}<small class="tiny" style="display:block">${new Date(x.created_at).toLocaleString('ar')}</small></span><b class="${x.amount>=0?'plus':'minus'}">${x.amount>0?'+':''}${x.amount}</b></div>`).join("") || '<div class="empty">لا توجد عمليات بعد</div>';

  renderReviews();
  renderOwnedTasks();
  renderMyCompletions();
  await renderAdmin();

  // تحديث حالة المكافأة اليومية بعد تحديث المحفظة
  try{
    await refreshDailyReward();
  }catch(e){
    console.error("Daily reward status error:",e);
    status("تعذر تحميل حالة المكافأة اليومية: "+e.message,true);
  }

  if(typeof window.render==="function") window.render();
}

function safe(v=""){
  return String(v).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function renderReviews(){
  const el=$("pendingReviews");
  if(!el)return;

  if(!session?.user){
    el.textContent="سجّل الدخول لعرض طلبات اعتماد المهام.";
    return;
  }

  if(!pendingReviews.length){
    el.textContent="لا توجد طلبات اعتماد معلّقة لطلباتك.";
    return;
  }

  el.innerHTML=pendingReviews.map(x=>`<div class="panel" style="margin:9px 0;padding:11px">
    <b>${safe(x.worker?.display_name||x.worker?.handle||"مستخدم")}</b>
    <div class="tiny">@${safe(x.worker?.handle||"")} • ${safe(x.task?.target_handle||"")} • ${safe(x.task?.task_type||"")}</div>
    <div class="tiny" style="margin-top:6px">إثبات المشارك: ${safe(x.note||"لم يرفق وصفاً")}</div>
    <div class="actions">
      <button class="btn success" onclick="window.WB.review('${x.id}',true)">اعتماد وإضافة العملات</button>
      <button class="btn secondary" onclick="window.WB.review('${x.id}',false)">رفض</button>
    </div>
  </div>`).join("");
}

function renderOwnedTasks(){
  const el=$("myCloudOrders");
  if(!el)return;

  if(!session?.user){
    el.textContent="سجّل الدخول لعرض طلباتك.";
    return;
  }

  if(!ownedTasks.length){
    el.textContent="لا توجد طلبات منشورة بعد.";
    return;
  }

  const labels={open:"نشط",paused:"متوقف مؤقتاً",completed:"مكتمل",cancelled:"ملغي"};

  el.innerHTML=ownedTasks.map(t=>{
    const done=Math.max(0,(t.requestedQty||0)-(t.qty||0));
    const canCancel=["open","paused"].includes(t.status);

    return `<div class="history">
      <span>
        <b>${safe(t.type==="follow"?"متابعين":t.type==="like"?"إعجابات":"تعليقات")} @${safe(t.targetHandle)}</b>
        <small class="tiny" style="display:block">المنجز: ${done}/${t.requestedQty} • المتبقي: ${t.qty} • ${labels[t.status]||t.status}</small>
      </span>
      ${canCancel?`<button class="btn secondary" style="padding:7px 10px" onclick="window.WB.cancelTask('${t.id}')">إلغاء واسترداد</button>`:""}
    </div>`;
  }).join("");
}

function renderMyCompletions(){
  const el=$("myCompletions");
  if(!el)return;

  if(!session?.user){
    el.textContent="سجّل الدخول لعرض إنجازاتك.";
    return;
  }

  if(!myCompletions.length){
    el.textContent="لم ترسل طلبات إنجاز بعد.";
    return;
  }

  const labels={pending:"بانتظار المراجعة",approved:"مقبول — تمت إضافة المكافأة",rejected:"مرفوض"};

  el.innerHTML=myCompletions.map(x=>`<div class="history">
    <span>
      <b>${safe(x.task?.task_type||"مهمة")} @${safe(x.task?.target_handle||"")}</b>
      <small class="tiny" style="display:block">${labels[x.status]||x.status}</small>
      ${x.note?`<small class="tiny" style="display:block">الإثبات: ${safe(x.note)}</small>`:""}
    </span>
    <b>${x.status==="approved"?"+"+safe(x.task?.reward_per_completion||0)+" 🪙":""}</b>
  </div>`).join("");
}

async function renderAdmin(){
  const panel=$("adminPanel"),el=$("adminUsers");
  if(!panel||!el)return;

  panel.hidden=currentRole!=="admin";
  if(currentRole!=="admin")return;

  el.textContent="جارٍ تحميل المستخدمين…";

  const {data,error}=await sb.rpc("admin_list_users");

  if(error){
    el.textContent="تعذر تحميل قائمة المستخدمين: "+error.message;
    return;
  }

  if(!data?.length){
    el.textContent="لا يوجد مستخدمون بعد.";
    return;
  }

  el.innerHTML=data.map(u=>`<div class="history" style="align-items:flex-start;gap:10px">
    <span>
      <b>${safe(u.display_name||u.handle)}</b>
      <small class="tiny" style="display:block">@${safe(u.handle)} • ${safe(u.role)} • الرصيد: ${u.balance} • المكتسب: ${u.earned}</small>
    </span>
    <button class="btn secondary" style="padding:7px 9px" onclick="window.WB.adminPrompt('${u.user_id}','${safe(u.handle)}')">تعديل الرصيد</button>
  </div>`).join("");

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
    promoReviewEl.innerHTML=promoReviews.length
      ?promoReviews.map(x=>`<div class="history">
        <span>
          <b>@${safe(x.promo?.target_handle||"")}</b>
          <small class="tiny" style="display:block">${safe(x.proof)}</small>
        </span>
        <span>
          <button class="btn success" onclick="window.WB.reviewPromo('${x.id}',true)">اعتماد</button>
          <button class="btn secondary" onclick="window.WB.reviewPromo('${x.id}',false)">رفض</button>
        </span>
      </div>`).join("")
      :'<div class="tiny">لا توجد إنجازات ترويجية بانتظار المراجعة.</div>';
  }
}

async function adminAdjustWallet(userId,amount,reason){
  if(currentRole!=="admin")throw new Error("ليس لديك صلاحية الإدارة");

  const {data,error}=await sb.rpc("admin_adjust_wallet",{
    p_user_id:userId,
    p_amount:amount,
    p_reason:reason
  });

  if(error)fail(error);

  await refresh();
  notify("تم تعديل الرصيد. الرصيد الجديد: "+data);
}

function adminPrompt(userId,handle){
  const raw=prompt("أدخل مقدار التعديل لحساب @"+handle+" (موجب للإضافة وسالب للخصم):");

  if(raw===null)return;

  const amount=Number(raw);

  if(!Number.isSafeInteger(amount)||amount===0){
    notify("أدخل رقماً صحيحاً غير صفري");
    return;
  }

  const reason=prompt("سبب تعديل الرصيد:");
  if(reason===null)return;

  adminAdjustWallet(userId,amount,reason.trim()).catch(e=>notify(e.message));
}

function setupRealtime(){
  if(channel) sb.removeChannel(channel);

  channel=sb.channel("wb-live-"+session.user.id)
    .on("postgres_changes",{event:"*",schema:"public",table:"tasks"},()=>refresh().catch(e=>status(e.message,true)))
    .on("postgres_changes",{event:"*",schema:"public",table:"task_completions"},()=>refresh().catch(e=>status(e.message,true)))
    .on("postgres_changes",{event:"*",schema:"public",table:"wallets",filter:`user_id=eq.${session.user.id}`},()=>refresh().catch(e=>status(e.message,true)))
    .subscribe();
}

async function connect(url,key){
  if(typeof createClient!=="function") throw new Error("تعذر تحميل مكتبة Supabase. تحقق من اتصال الإنترنت ثم أعد تحميل الصفحة.");
  if(!url || !key) throw new Error("أدخل رابط Supabase والمفتاح العام");

  let parsed;
  try{
    parsed=new URL(url);
  }catch{
    throw new Error("رابط Supabase غير صحيح");
  }

  if(parsed.protocol!=="https:") throw new Error("يجب استخدام رابط HTTPS الآمن");

  if(key.startsWith("sb_secret_")) throw new Error("هذا مفتاح سري. استخدم مفتاح anon أو publishable فقط، ولا تضع service_role هنا.");

  if(key.split(".").length===3){
    try{
      const payload=JSON.parse(atob(key.split(".")[1].replace(/-/g,"+").replace(/_/g,"/")));
      if(payload.role==="service_role")throw new Error("هذا مفتاح service_role السري. استخدم anon فقط.");
    }catch(e){
      if(String(e.message||"").includes("service_role"))throw e;
    }
  }

  if(!key.startsWith("sb_publishable_") && key.length<30) throw new Error("المفتاح العام غير مكتمل؛ استخدم anon أو publishable فقط");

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
  if(error)fail(error);

  session=data.session;

  const {data:{subscription}}=sb.auth.onAuthStateChange((_event,newSession)=>{
    session=newSession;

    if(session){
      setupRealtime();
      setTimeout(()=>refresh().catch(e=>status(e.message,true)),0);
      if(window.setWateenoAuth)window.setWateenoAuth(true);
    }else{
      cloudTasks=[];
      ownedTasks=[];
      currentWallet=null;
      currentTransactions=[];
      pendingReviews=[];
      myCompletions=[];
      dailyRewardState={
        last_claim_at:null,
        next_claim_at:null,
        can_claim:true
      };

      if(channel){
        sb.removeChannel(channel);
        channel=null;
      }

      if(window.setWateenoAuth)window.setWateenoAuth(false);

      if(typeof window.renderDailyReward==="function"){
        window.renderDailyReward(null);
      }

      renderReviews();

      if(typeof window.render==="function")window.render();
    }
  });

  authSubscription=subscription;

  status(session?"متصل — تم استعادة جلسة المستخدم":"متصل — سجّل الدخول");

  if(session){
    setupRealtime();
    await refresh();
    if(window.setWateenoAuth)window.setWateenoAuth(true);
  }

  return true;
}

async function signUp(email,password,handle){
  if(!sb)throw new Error("اربط Supabase أولاً");

  const clean=String(handle||"").toLowerCase().replace(/[^a-z0-9_]/g,"").slice(0,24);

  if(!email||password.length<8||clean.length<3)throw new Error("أدخل بريداً صحيحاً وكلمة مرور من 8 أحرف على الأقل واسم مستخدم من 3 أحرف");

  const {data,error}=await sb.auth.signUp({
    email,
    password,
    options:{
      data:{
        handle:clean,
        display_name:handle.trim()
      }
    }
  });

  if(error)fail(error);

  session=data.session;

  if(session){
    setupRealtime();
    await refresh();
    status("تم إنشاء الحساب وتسجيل الدخول");
    if(window.setWateenoAuth)window.setWateenoAuth(true);
  }else{
    status("تم إنشاء الحساب. أكّد بريدك الإلكتروني ثم سجّل الدخول.");
  }
}

async function signIn(email,password){
  if(!sb)throw new Error("اربط Supabase أولاً");
  if(!email||!password)throw new Error("أدخل البريد وكلمة المرور");

  const {data,error}=await sb.auth.signInWithPassword({email,password});
  if(error)fail(error);

  session=data.session;
  setupRealtime();
  await refresh();

  status("تم تسجيل الدخول");

  if(window.setWateenoAuth)window.setWateenoAuth(true);
}

async function signOut(){
  if(!sb)return;

  const {error}=await sb.auth.signOut();
  if(error)fail(error);

  session=null;
  cloudTasks=[];
  ownedTasks=[];
  currentWallet=null;
  currentTransactions=[];
  pendingReviews=[];
  myCompletions=[];
  currentRole="user";

  dailyRewardState={
    last_claim_at:null,
    next_claim_at:null,
    can_claim:true
  };

  if(channel){
    await sb.removeChannel(channel);
    channel=null;
  }

  currentRole="user";
  status("تم تسجيل الخروج");

  if(window.setWateenoAuth)window.setWateenoAuth(false);

  if(typeof window.renderDailyReward==="function"){
    window.renderDailyReward(null);
  }

  renderReviews();

  if(typeof window.render==="function")window.render();
}

async function createTask({type,owner,url,image,qty,reward}){
  if(!session)throw new Error("سجّل الدخول أولاً");

  const {data,error}=await sb.rpc("create_task",{
    p_task_type:type,
    p_target_handle:owner,
    p_target_url:url,
    p_preview_image_url:image||null,
    p_requested_count:qty,
    p_reward_per_completion:reward
  });

  if(error)fail(error);

  await refresh();
  return data;
}

async function claimTask(taskId,proofNote){
  if(!session)throw new Error("سجّل الدخول أولاً");
  if(!proofNote || !proofNote.trim())throw new Error("وصف الإنجاز أو رابط الإثبات مطلوب");

  const {data,error}=await sb.rpc("claim_task_with_proof",{
    p_task_id:taskId,
    p_proof_note:proofNote.trim()
  });

  if(error)fail(error);

  await refresh();
  return data;
}

async function review(completionId,approve){
  const {data,error}=await sb.rpc("review_completion",{
    p_completion_id:completionId,
    p_approve:approve
  });

  if(error)fail(error);

  await refresh();

  notify(approve?"تم اعتماد الإنجاز وإضافة المكافأة":"تم رفض طلب الإنجاز");
}

async function cancelTask(taskId){
  const {data,error}=await sb.rpc("cancel_task",{
    p_task_id:taskId
  });

  if(error)fail(error);

  await refresh();

  notify(`تم إلغاء الطلب واسترداد ${data||0} عملة`);
}

async function saveOwnerPromo({type,handle,url,reward,active}){
  const {data,error}=await sb.rpc("admin_save_owner_promo",{
    p_task_type:type,
    p_target_handle:handle,
    p_target_url:url||null,
    p_reward:reward,
    p_active:active
  });

  if(error)fail(error);

  await refresh();
  return data;
}

async function deleteOwnerPromo(){
  const {error}=await sb.rpc("admin_delete_owner_promo");

  if(error)fail(error);

  ownerPromo=null;
  await refresh();
}

async function claimPromo(id,proof){
  const {error}=await sb.rpc("claim_owner_promo_with_proof",{
    p_promo_task_id:id,
    p_proof:proof
  });

  if(error)fail(error);

  await refresh();
}

async function reviewPromo(id,approve){
  const {error}=await sb.rpc("review_owner_promo_completion",{
    p_completion_id:id,
    p_approve:approve
  });

  if(error)fail(error);

  await refresh();

  notify(approve?"تم اعتماد المهمة الترويجية وإضافة المكافأة":"تم رفض الإنجاز الترويجي");
}

async function updateProfile(name,handle){
  if(!session)throw new Error("سجّل الدخول أولاً");

  const clean=handle.toLowerCase().replace(/[^a-z0-9_]/g,"").slice(0,24);

  if(clean.length<3)throw new Error("اسم المستخدم يجب أن يتكون من 3 أحرف على الأقل باستخدام أحرف إنجليزية أو أرقام أو _");
  if(!name || name.length>60)throw new Error("اسم العرض مطلوب ولا يتجاوز 60 حرفاً");

  const {error}=await sb.from("profiles").update({
    display_name:name,
    handle:clean
  }).eq("id",session.user.id);

  if(error)fail(error);

  await refresh();
}

async function uploadMedia(file){
  if(!session)throw new Error("سجّل الدخول أولاً");
  if(!file || file.size>5*1024*1024)throw new Error("حجم الصورة يجب ألا يتجاوز 5 ميغابايت");
  if(!/^image\/(jpeg|png|webp)$/.test(file.type))throw new Error("الصيغ المسموحة: JPG وPNG وWEBP");

  const ext=file.type.split("/")[1];
  const path=`${session.user.id}/${crypto.randomUUID()}.${ext}`;

  const {error}=await sb.storage.from("task-media").upload(path,file,{
    upsert:false,
    contentType:file.type
  });

  if(error)fail(error);

  const {data}=sb.storage.from("task-media").getPublicUrl(path);

  return data.publicUrl;
}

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

  // وظائف المكافأة اليومية الجديدة
  claimDailyReward,
  refreshDailyReward,

  isCloudReady:()=>!!sb,
  isSignedIn:()=>!!session?.user,

  getTasks:()=>cloudTasks,
  getTask:(id)=>cloudTasks.find(t=>t.id===id),
  getOwnerPromo:()=>ownerPromo,

  getWallet:()=>currentWallet||{balance:0,earned:0},
  getTransactions:()=>currentTransactions,
  getOwnedTasks:()=>ownedTasks,
  getMyCompletions:()=>myCompletions,

  // قراءة حالة المكافأة اليومية
  getDailyRewardStatus:()=>dailyRewardState,

  getUser:()=>session?.user||null,
  getRole:()=>currentRole
};

window.addEventListener("DOMContentLoaded",()=>{
  $("adminRefresh")?.addEventListener("click",()=>renderAdmin().catch(e=>notify(e.message)));

  $("savePromo")?.addEventListener("click",async()=>{
    try{
      const type=$("promoType").value;
      const handle=$("promoHandle").value.trim().replace(/^@/,"");
      const url=$("promoUrl").value.trim();

      if(!handle)throw new Error("أدخل اسم الحساب المستهدف");
      if(type!=="follow"&&!url)throw new Error("أدخل رابط المنشور");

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
      if(!ownerPromo)throw new Error("لا توجد مهمة لإيقافها");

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
      if(!confirm("حذف المهمة الترويجية؟"))return;

      await deleteOwnerPromo();
      notify("تم حذف المهمة الترويجية");
    }catch(e){
      notify(e.message);
    }
  });

  $("signUpBtn")?.addEventListener("click",async()=>{
    try{
      await signUp(
        $("authEmail").value.trim(),
        $("authPassword").value,
        $("authHandle").value.trim()
      );

      notify("تم إرسال طلب إنشاء الحساب");
    }catch(e){
      notify(e.message);
    }
  });

  $("signInBtn")?.addEventListener("click",async()=>{
    try{
      await signIn(
        $("authEmail").value.trim(),
        $("authPassword").value
      );

      notify("تم تسجيل الدخول");
    }catch(e){
      notify(e.message);
    }
  });

  $("signOutBtn")?.addEventListener("click",async()=>{
    try{
      await signOut();
      notify("تم تسجيل الخروج");
    }catch(e){
      notify(e.message);
    }
  });

  if(APP_CONFIG.supabaseUrl && APP_CONFIG.supabaseAnonKey){
    connect(APP_CONFIG.supabaseUrl,APP_CONFIG.supabaseAnonKey).catch(e=>{
      status("تعذر الاتصال: "+e.message,true);

      if(window.setWateenoAuth)window.setWateenoAuth(false);
    });
  }else{
    status("التطبيق قيد الإعداد. لم تُضف بيانات اتصال الخادم بعد.",true);
  }
});
