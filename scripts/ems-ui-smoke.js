import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { chromium } from 'playwright';

// Exercise the shipped HTML/CSS/scripts in a real browser. API fixtures keep
// these navigation regressions independent of database seeding and mail setup.
const publicDir=new URL('../public/',import.meta.url);
const assets={
  '/':['index.html'],
  '/styles.css':['styles.css'],
  '/ems-theme.css':['ems-theme.css'],
  '/workflow-access.js':['workflow-access.js'],
  '/app.js':['app.js','request-type.js'],
  '/ecf-admin.js':['ecf-admin.js','ecf-profile.js'],
  '/ems.js':['ems.js'],
  '/dashboard-drafts.js':['dashboard-drafts.js'],
  '/cash.js':['cash.js'],
  '/cash.css':['cash.css'],
  '/executive-workflow.js':['executive-workflow.js']
};
const server=http.createServer(async(req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(['/assets/metrotech-logo.png','/assets/metrotech-favicon.svg'].includes(pathname)){
    try{
      const body=await fs.readFile(new URL('.'+pathname,publicDir));
      res.setHeader('Content-Type',pathname.endsWith('.svg')?'image/svg+xml':'image/png');
      res.end(body);
    }catch{res.writeHead(404);res.end()}
    return;
  }
  const files=assets[pathname];
  if(!files){res.writeHead(404);res.end();return}
  try{
    const body=(await Promise.all(files.map(file=>fs.readFile(new URL(file,publicDir),'utf8')))).join('\n\n');
    res.setHeader('Content-Type',pathname.endsWith('.js')?'text/javascript':pathname.endsWith('.css')?'text/css':'text/html');
    res.end(body);
  }catch(error){res.writeHead(500);res.end(error.message)}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const errors=[];
let browser;

function employee(role,ecfRole=role){
  return {email:`${ecfRole.toLowerCase()}@example.test`,name:`UI ${ecfRole}`,role,ecfRole,
    employee_id:'UI-001',department:'Operations',location:'Jakarta',division:'Service',
    signature_file:'/test/signature.png',must_change_password:false,must_upload_signature:false};
}
function row(form_type,status,id){
  return {id,ref_no:`${form_type}-${id}`,form_type,request_type:'EXPENSE',status,
    requester_email:'requestor@example.test',employee_name:'UI Requestor',
    checker_email:'checker@example.test',reviewer_email:'reviewer@example.test',approver_email:'approver@example.test',
    payment_summary:[{category:'Travel Expense',purpose:'Travel <script>literal</script>'},{category:'Others',purpose:'Second purpose visible'}],
    request_date:'2026-09-23',total:100000,revision:1,last_rejection_reason:''};
}
const revisionRow={...row('ECF','CHECK_REJECTED','revision'),last_rejection_reason:'Update receipt',
  service_order_number:'SO-ORIGINAL'};

async function session(user,{signedIn=true,dashboard={totals:[],trend:[],categories:[]},initialHistoryStatus='APPROVED'}={}){
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.message));
  let active=signedIn?user:null;
  let historyStatus=initialHistoryStatus,paid=false;
  const writes=[];
  await page.route(`${origin}/api/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    const method=request.method();
    let data={},status=200;
    if(method!=='GET')writes.push({path,method,body:request.postData()||''});
    if(path==='/api/auth-mode')data={localLoginEnabled:true,googleAuthReady:false};
    else if(path==='/api/login'){active=user;data={employee:user}}
    else if(path==='/api/logout'){active=null}
    else if(!active){status=401;data={error:'Authentication required'}}
    else if(path==='/api/me'){
      const stage=user.ecfRole==='CHECKER'?'PENDING_CHECK':user.role==='APPROVER'?'PENDING_APPROVAL':'PENDING_REVIEW';
      const tasks=[row('ECF',stage,'task')];
      if(stage!=='PENDING_CHECK')tasks.push(row('ERF',stage,'erf-task'));
      data={employee:active,requests:user.role==='REQUESTOR'||
        (user.role==='NONE'&&user.ecfRole==='REQUESTOR')?[revisionRow]:tasks,
        tasks:user.ecfRole==='REQUESTOR'||user.ecfRole==='NONE'||user.role==='ADMIN'?[]:tasks,
        history:historyStatus==='APPROVED'?[{...row('ECF',historyStatus,'history'),waiting_for_role:{PENDING_CHECK:'Checker',PENDING_REVIEW:'Reviewer',PENDING_APPROVAL:'Approver'}[historyStatus],waiting_for_name:'UI Assigned Person'}]:[],
        myRequests:user.role==='REQUESTOR'||
          (user.role==='NONE'&&user.ecfRole==='REQUESTOR')?[revisionRow]:[]};
    }else if(path==='/api/ems/dashboard')data=dashboard;
    else if(path==='/api/ems/dashboard/requests'){
      const query=new URL(request.url()).searchParams,state=query.get('state'),form=query.get('formType');
      const stage=user.ecfRole==='CHECKER'?'PENDING_CHECK':user.role==='APPROVER'?'PENDING_APPROVAL':'PENDING_REVIEW';
      const history={...row('ECF',historyStatus,'history'),payment_status:paid?'PAID':'UNPAID',waiting_for_role:{PENDING_CHECK:'Checker',PENDING_REVIEW:'Reviewer',PENDING_APPROVAL:'Approver'}[historyStatus],waiting_for_name:'UI Assigned Person'};
      const requests=form!=='ALL'?[row(form,state==='approved'?'APPROVED':'PENDING_REVIEW','filtered')]:
        state==='approved'?(historyStatus==='APPROVED'?[history]:[]):
        state==='action'?[row('ECF',stage,'task')]:historyStatus!=='APPROVED'?[history]:user.ecfRole==='REQUESTOR'?[revisionRow]:[row('ECF',stage,'task')];
      data={requests,total:requests.length,offset:0,limit:50};
    }
    else if(path==='/api/profile/payment/read')data={paymentProfile:{paymentTo:'Test User',bankName:'Bank Mandiri',bankCode:'008',accountNumber:'001234567890'}};
    else if(path==='/api/profile/payment/banks/read')data={banks:[{name:'Bank Mandiri',code:'008'},{name:'BCA',code:'014'}]};
    else if(path==='/api/drafts')data={drafts:[]};
    else if(path==='/api/requests/history/payment'&&method==='POST'){paid=true;data={payment_status:'PAID'}}
    else if(path==='/api/requests/task' || path==='/api/requests/history'){
      const state=path.endsWith('history')?historyStatus:user.ecfRole==='CHECKER'?'PENDING_CHECK':
        user.role==='REVIEWER'?'PENDING_REVIEW':'PENDING_APPROVAL';
      data={request:{...row('ECF',state,path.split('/').pop()),checker_name:'UI Checker',payment_status:paid?'PAID':'UNPAID',can_confirm_payment:user.role==='REVIEWER'&&!paid,
        reviewer_name:'UI Reviewer',approver_name:'UI Approver',
        payment_to:'Test Account Holder',bank_name:'Test Bank',bank_code:'008',account_number:'001234567890'},items:[],documents:{},
        actions:[{action:'CHECK_APPROVED',actor_name:'UI Checker',actor_role:'REQUESTOR',created_at:'2026-09-25'}]};
    }
    else if(path==='/api/requests/history/recall' && method==='POST'){
      historyStatus='RECALLED';data={ok:true,status:historyStatus,refNo:'ECF-history'};
    }
    else if(path==='/api/cash/log')data={logs:[{id:'12',action:'CREATED',actor_email:'cash@example.test',actor_name:'Cash Manager',created_at:'2026-11-19T07:00:00.000Z',entry_id:'22222222-2222-4222-8222-222222222222',activity:'Domain renewal',book:'2026'}],total:1,offset:0,limit:50};
    else if(path==='/api/cash/books')data={books:[{id:'11111111-1111-4111-8111-111111111111',label:'2026',year:2026}],categories:['Cash Deposit','Software & Subscription','Tools']};
    else if(path==='/api/cash/overview')data={totals:{opening:'0.00',income:'2000000.10',outcome:'165726.00',balance:'1834274.10'},trend:[{month:'2026-10',income:'2000000.10',outcome:'165726.00'}],categories:[{category:'Software & Subscription',amount:'165726.00'}]};
    else if(path==='/api/cash/entries'&&method==='GET')data={entries:[{id:'22222222-2222-4222-8222-222222222222',date:'2026-11-18',category:'Software & Subscription',activity:'Domain renewal & subscriptions '+('long detail '.repeat(12)),income:'0.00',outcome:'165726.00',balance:'1834274.10',origin:'LEGACY',source_row:104}],total:1,offset:0,limit:50};
    else if(path==='/api/cash/entries/22222222-2222-4222-8222-222222222222'&&['PATCH','DELETE'].includes(method))data={ok:true};
    else if(path==='/api/cash/entries'&&method==='POST'){status=201;data={...JSON.parse(request.postData()),version:1};}
    else if(path==='/api/cash/entries/22222222-2222-4222-8222-222222222222/audit')data={entry:{id:'22222222-2222-4222-8222-222222222222',category:'Software & Subscription',activity:'Domain renewal',notes:'Source note',income:'0.00',outcome:'165726.00',origin:'LEGACY',source_row:104,version:1},audit:[]};
    else if(path==='/api/admin/cash/access')data={users:[{email:'cash@example.test',name:'Cash Manager',access:'MANAGE',active:true}]};
    else if(path==='/api/admin/cash/backup')data={settings:{spreadsheet_id:'fixture_cash_workbook_123456',enabled:false,hour_wib:2},credentialConfigured:false,runs:[]};
    else if(path==='/api/admin/users')data={users:[{...employee('REQUESTOR'),active:true,username:'ui-requestor',has_signature:true}]};
    else if(path==='/api/admin/app-settings')data={settings:{appBaseUrl:'https://ems.example.test',ecfRoles:[]},readiness:{}};
    else if(path==='/api/requests/revision')data={request:revisionRow,items:[{
      line_no:1,category:'Travel Expense',purpose:'Claim revision',payment_date:'2026-09-23',amount:100000,evidence_names:['proof.pdf']
    }],actions:[],documents:{}};
    else if(path==='/api/requests/revision/revise')data={refNo:revisionRow.ref_no,status:'PENDING_CHECK',requestId:'revision'};
    else if(path==='/api/requests'&&method==='POST')data={refNo:'ERF-new',status:'PENDING_REVIEW',requestId:'new'};
    else if(path==='/api/ecf/claims'&&method==='POST')data={refNo:'ECF-new',status:'PENDING_CHECK',requestId:'new'};
    else if(path==='/api/requests/new')data={request:{reviewer_name:'Reviewer',approver_name:'Approver'}};
    else {status=404;data={error:`Unexpected UI API ${method} ${path}`};errors.push(data.error)}
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)});
  });
  await page.goto(origin);
  if(signedIn)await page.locator('#emsHome').waitFor({state:'visible'});
  else await page.locator('#loginCard').waitFor({state:'visible'});
  return {context,page,writes};
}

async function login(page){
  await page.locator('#loginUsername').fill('ui-user');
  await page.locator('#loginPassword').fill('ui-fixture-password');
  await page.locator('#loginBtn').click();
  await page.locator('#emsHome').waitFor({state:'visible'});
}

async function assertAdmin(page){
  assert(await page.locator('#emsAdminNav').isVisible(),'Admin navigation must be visible.');
  assert(!await page.locator('#emsTransactionsNav').isVisible(),'Admin must not see transactions.');
  assert(!await page.locator('#emsActivityNav').isVisible(),'Admin must not see activity.');
  assert.equal(await page.locator('#emsNav').getByText('My Profile',{exact:true}).count(),0);
  await page.locator('#adminUsersTab').click();
  await page.locator('#adminUsersTable').waitFor({state:'visible'});
  assert((await page.locator('#adminUsersTable').innerText()).includes('ECF Access'));
  await page.getByRole('button',{name:'+ Create User',exact:true}).click();
  assert(await page.locator('#adminWorkflowRoles').isVisible());
  const erfRequestor=page.locator('#adminWorkflowRoles input[data-form="ERF"][value="REQUESTOR"]');
  await erfRequestor.uncheck();
  await page.locator('#adminWorkflowRoles input[data-form="ECF"][value="CHECKER"]').check();
  await page.locator('#adminWorkflowRoles input[data-form="ECF"][value="REQUESTOR"]').check();
  assert.deepEqual(await page.evaluate(()=>adminSelectedWorkflowRoles()),{ERF:[],ECF:['REQUESTOR','CHECKER']});
  await page.evaluate(()=>closeAdminUserModal());
  await page.locator('#adminAppTab').click();
  await page.waitForFunction(()=>document.querySelector('#appBaseUrl').value==='https://ems.example.test');
  assert(await page.locator('#appSmtpHost').isVisible());
}

async function addPayment(page,purpose,{evidence=false}={}){
  await page.locator('#categoryButton').click();
  await page.locator('#categoryMenu [data-value="Transportation"]').click();
  await page.locator('#purpose').fill(purpose);
  await page.locator('#paymentDate').fill('2026-09-23');
  await page.locator('#amount').fill('100000');
  if(evidence)await page.locator('#evidence').setInputFiles({name:'proof.pdf',mimeType:'application/pdf',buffer:Buffer.from('UI fixture')});
  await page.locator('#addPaymentBtn').click();
}

async function assertAdminWorkflowControls(page){
  const reviewer={...employee('REVIEWER'),email:'ui-reviewer@example.test',name:'UI Reviewer',active:true,username:'ui-reviewer',
    workflow_roles:{ERF:['REVIEWER'],ECF:['REVIEWER']}};
  await page.evaluate(user=>{adminUsers.push(user);openAdminUserModal(encodeURIComponent(user.email))},reviewer);
  await page.locator('#adminWorkflowDisplayName').fill('Dimas');
  const erf=page.locator('#adminWorkflowReviewERFButton'),ecf=page.locator('#adminWorkflowReviewECFButton');
  assert(await page.locator('[data-workflow-bypass="ERF"]').isDisabled());
  await erf.click();
  assert(await page.locator('#adminWorkflowReviewERFMenu [data-value="SECONDARY"]').isDisabled());
  await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
  assert.equal(await erf.locator('span').first().innerText(),'Primary — shared queue');
  await ecf.click();await page.locator('#adminWorkflowReviewECFMenu [data-value="PRIMARY"]').click();
  await erf.click();await page.keyboard.press('Escape');
  assert.equal(await erf.getAttribute('aria-expanded'),'false');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adminWorkflowReviewERFButton');
  assert.equal(await page.locator('#adminWorkflowOptions select:visible').count(),0);
  assert.equal(await page.locator('#adminWorkflowDisplayName').evaluate(el=>getComputedStyle(el).height),
    await page.locator('#adminUsername').evaluate(el=>getComputedStyle(el).height));
  for(const viewport of [{width:1440,height:1000},{width:390,height:844},{width:320,height:568}]){
    await page.setViewportSize(viewport);
    await ecf.click();
    const option=page.locator('#adminWorkflowReviewECFMenu [data-value="PRIMARY"]');
    assert(await option.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}),
      'Workflow options must remain fully visible and tappable.');
    assert(await page.locator('#adminUserModal .profile-modal-panel').evaluate(el=>el.scrollWidth<=el.clientWidth));
    if(process.env.EMS_UI_SCREENSHOTS){
      await fs.mkdir(process.env.EMS_UI_SCREENSHOTS,{recursive:true});
      await page.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/admin-workflow-${viewport.width}.png`});
    }
    await option.click();
    await page.locator('#saveAdminUserBtn').click({trial:true});
  }
  let submitted;
  await page.route(`${origin}/api/admin/users/${encodeURIComponent(reviewer.email)}`,route=>{
    submitted=JSON.parse(route.request().postData());
    return route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true})});
  });
  await page.locator('#saveAdminUserBtn').click();
  await page.locator('#adminUserModal').waitFor({state:'hidden'});
  await page.waitForFunction(()=>!document.querySelector('#saveAdminUserBtn').disabled);
  assert.deepEqual(submitted.workflowOptions,{displayName:'Dimas',ERF:{review:'PRIMARY',check:'PRIMARY',bypass:false},ECF:{review:'PRIMARY',check:'PRIMARY',bypass:false}});
  assert.deepEqual(submitted.workflowRoles,reviewer.workflow_roles);
  await page.setViewportSize({width:1440,height:1000});
  const owner={...employee('APPROVER'),email:'ui-owner@example.test',active:true,username:'ui-owner',
    workflow_roles:{ERF:['REQUESTOR','REVIEWER','APPROVER'],ECF:['REQUESTOR','CHECKER','REVIEWER','APPROVER']},
    workflow_options:{ERF:{review:'SECONDARY',bypass:true},ECF:{review:'SECONDARY',check:'SECONDARY',bypass:true}}};
  await page.evaluate(user=>{adminUsers.push(user);openAdminUserModal(encodeURIComponent(user.email))},owner);
  await page.locator('#adminWorkflowCheckButton').click();
  assert(await page.locator('#adminWorkflowCheckMenu [data-value="SECONDARY"]').isEnabled());
  await page.locator('#adminWorkflowCheckMenu [data-value="PRIMARY"]').click();
  await page.locator('#adminWorkflowCheckButton').click();
  await page.locator('#adminWorkflowCheckMenu [data-value="SECONDARY"]').click();
  assert.equal(await page.evaluate(()=>adminSelectedWorkflowOptions().ECF.check),'SECONDARY');
  await page.locator('#adminWorkflowRoles [data-form="ECF"][value="APPROVER"]').uncheck();
  assert(await page.locator('[data-workflow-bypass="ECF"]').isDisabled());
  assert.equal(await page.evaluate(()=>adminSelectedWorkflowOptions().ECF.review),'ASSIGNED');
  assert.equal(await page.evaluate(()=>adminSelectedWorkflowOptions().ECF.check),'PRIMARY');
  await page.evaluate(()=>closeAdminUserModal());
}

try{
  browser=await chromium.launch({headless:true,
    executablePath:process.env.EMS_UI_CHROMIUM_PATH||undefined});
  // A delayed session response must never expose the login form during refresh.
  const refreshing=await session(employee('APPROVER'));
  const refreshPage=refreshing.page;
  for(const outcome of ['authenticated','guest','unavailable']){
    let releaseSession;
    const sessionGate=new Promise(resolve=>{releaseSession=resolve});
    await refreshPage.route(`${origin}/api/me`,async route=>{
      await sessionGate;
      if(outcome==='authenticated')await route.fallback();
      else await route.fulfill({status:outcome==='guest'?401:503,
        contentType:'application/json',body:JSON.stringify({error:'Session unavailable'})});
    });
    await refreshPage.reload({waitUntil:'domcontentloaded'});
    assert(!await refreshPage.locator('#loginCard').isVisible(),'Do not flash login while checking the session.');
    assert(await refreshPage.locator('#sessionStatus').isVisible(),'Show a neutral session loading state.');
    releaseSession();
    if(outcome==='authenticated')await refreshPage.locator('#emsHome').waitFor({state:'visible'});
    else if(outcome==='guest')await refreshPage.locator('#loginCard').waitFor({state:'visible'});
    else{
      await refreshPage.locator('#sessionRetry').waitFor({state:'visible'});
      assert(!await refreshPage.locator('#loginCard').isVisible(),'A server error does not mean the session expired.');
    }
    await refreshPage.unroute(`${origin}/api/me`);
    if(outcome==='unavailable'){
      await refreshPage.locator('#sessionRetry').click();
      await refreshPage.locator('#emsHome').waitFor({state:'visible'});
    }
  }
  await refreshing.context.close();

  // Action controls must fit and receive taps without landscape or horizontal scrolling.
  for(const [role,ecfRole] of [['NONE','CHECKER'],['REVIEWER','REVIEWER'],['APPROVER','APPROVER']]){
    const mobile=await session(employee(role,ecfRole));
    const page=mobile.page;
    await page.evaluate(()=>openRequest('task'));
    await page.locator('#decisionPanel').waitFor({state:'visible'});
    await page.evaluate(()=>{
      document.querySelector('#detailRef').textContent='ECF-METROTECH-2026-000000000000012345';
      document.querySelector('#detailItems').innerHTML='<tr><td>1</td><td>Accommodation</td><td>'+('Long payment description '.repeat(20))+'</td><td>2026-09-30</td><td>'+('receipt'.repeat(30))+'.pdf</td><td class="money">Rp123.456.789</td></tr>';
    });
    for(const viewport of [{width:320,height:568},{width:390,height:844},{width:844,height:390},{width:390,height:400}]){
      await page.setViewportSize(viewport);
      await page.locator('#decisionReason').fill('Please correct the receipt');
      for(const selector of ['#approveBtn','#rejectBtn','#detailModal .modal-head-actions .btn:last-child']){
        const reachable=await page.locator(selector).evaluate(el=>{
          const r=el.getBoundingClientRect();
          return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight &&
            el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        });
        assert(reachable,`${role}/${ecfRole} ${selector} must be fully visible and tappable at ${viewport.width}x${viewport.height}.`);
        await page.locator(selector).click({trial:true});
      }
      assert(await page.locator('#detailModal .modal-panel').evaluate(el=>el.scrollWidth<=el.clientWidth),'The modal must not scroll sideways.');
      assert(await page.locator('#detailItems .money').evaluate(el=>getComputedStyle(el).whiteSpace==='nowrap'),'Keep amounts together.');
      if(process.env.EMS_UI_SCREENSHOTS && role==='APPROVER'){
        await fs.mkdir(process.env.EMS_UI_SCREENSHOTS,{recursive:true});
        await page.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/approval-${viewport.width}x${viewport.height}.png`});
      }
    }
    await mobile.context.close();
  }

  const admin=await session(employee('ADMIN','NONE'));
  await assertAdmin(admin.page);
  await assertAdminWorkflowControls(admin.page);
  assert.equal(await admin.page.locator('#roleTitle').innerText(),'Admin Dashboard');
  assert(!await admin.page.locator('#profile').isVisible(),'Admin has no employee details on Dashboard.');
  await admin.page.reload();
  await admin.page.locator('#emsHome').waitFor({state:'visible'});
  await assertAdmin(admin.page);
  const geometry=await admin.page.locator('#emsNav').boundingBox();
  assert.equal(geometry.x,0,'Navigation must stay in the left sidebar.');
  assert.equal(geometry.y,60,'Sidebar must start below the header.');
  assert.equal(geometry.y+geometry.height,1000,'Sidebar must reach the viewport bottom.');
  await admin.page.locator('#emsAdminNav summary').click();
  assert(!await admin.page.locator('#adminUsersTab').isVisible(),'Desktop navigation groups must collapse.');
  await admin.page.locator('#emsAdminNav summary').click();
  assert.equal(await admin.page.locator('[data-ems-view="admin-app"]').getAttribute('aria-current'),'page');
  assert.equal(await admin.page.locator('.ems-nav .active').evaluate(el=>getComputedStyle(el).color),'rgb(11, 55, 104)','Keep Metrotech navy.');
  assert(await admin.page.locator('.ems-nav .active').evaluate(el=>getComputedStyle(el,'::before').maskImage!=='none'),'Navigation icons must render.');
  assert(await admin.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Desktop must not overflow.');
  await admin.page.setViewportSize({width:390,height:844});
  await admin.page.locator('#emsSidebarToggle').click();
  await admin.page.waitForFunction(()=>Math.abs(document.querySelector('#emsNav').getBoundingClientRect().left)<1);
  await admin.page.locator('#emsAdminNav summary').click();
  assert(!await admin.page.locator('#adminUsersTab').isVisible(),'Mobile administration must collapse.');
  await admin.page.locator('#emsAdminNav summary').click();
  await admin.page.locator('#adminUsersTab').click();
  assert.equal(await admin.page.locator('#emsSidebarToggle').getAttribute('aria-expanded'),'false');
  assert(await admin.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Mobile must not overflow.');
  await admin.page.locator('#emsSidebarToggle').click();
  await admin.page.locator('#emsAdminNav summary').click();
  await admin.page.setViewportSize({width:1440,height:1000});
  assert(!await admin.page.locator('#adminUsersTab').isVisible(),'Keep the disclosure choice when resizing.');
  await admin.page.locator('#emsAdminNav summary').click();
  await admin.page.locator('#adminUsersTab').waitFor({state:'visible'});
  assert.equal(await admin.page.locator('#emsSidebarToggle').getAttribute('aria-expanded'),'false');
  await admin.context.close();

  const chartUser=await session(employee('REQUESTOR','REQUESTOR'),{dashboard:{
    totals:[{form_type:'ERF',status:'APPROVED',amount:2000000,count:2},
      {form_type:'ECF',status:'APPROVED',amount:1000000,count:1},
      {form_type:'ECF',status:'PENDING_CHECK',amount:250000,count:1}],
    trend:[{month:'2026-08',form_type:'ERF',amount:800000},{month:'2026-09',form_type:'ERF',amount:1200000},
      {month:'2026-09',form_type:'ECF',amount:1000000}],
    categories:[{category:'Akamai Expenses – Deployment',form_type:'ERF',amount:1200000},
      {category:'Bank Action',form_type:'ECF',amount:1000000}]
  }});
  await chartUser.page.locator('#emsTrend svg').waitFor();
  assert.equal(await chartUser.page.locator('#emsDistribution svg circle').count(),2);
  assert((await chartUser.page.locator('#emsMetrics').innerText()).includes('2 approved requests'));
  assert.equal(await chartUser.page.locator('.ems-metric-group').count(),2);
  assert.equal(await chartUser.page.locator('.ems-metric-cell').count(),4);
  await chartUser.page.getByRole('button',{name:'ERF In Progress',exact:true}).click();
  await chartUser.page.getByText('ERF-filtered',{exact:true}).waitFor();
  assert((await chartUser.page.locator('#emsHistoryFilterLabel').innerText()).includes('ERF · In Progress'));
  await chartUser.page.locator('#emsHistoryFilter').getByRole('button',{name:'Dashboard',exact:true}).click();
  await chartUser.page.locator('.ems-chart-data summary').click();
  assert.equal(await chartUser.page.locator('.ems-chart-data tbody tr').count(),6);
  const firstMonth=await chartUser.page.locator('.ems-chart-data tbody tr').first().innerText();
  assert(/\d{4}-\d{2}/.test(firstMonth),'Monthly chart must include dated amounts.');
  await chartUser.page.locator('.ems-chart-data summary').click();
  if(process.env.EMS_UI_SCREENSHOTS){
    await fs.mkdir(process.env.EMS_UI_SCREENSHOTS,{recursive:true});
    await chartUser.page.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/dashboard.png`,fullPage:true});
  }
  await chartUser.page.setViewportSize({width:390,height:844});
  assert(await chartUser.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Charts must fit on mobile.');
  if(process.env.EMS_UI_SCREENSHOTS)
    await chartUser.page.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/dashboard-mobile.png`,fullPage:true});
  await chartUser.page.setViewportSize({width:1440,height:1000});
  await chartUser.page.locator('[data-ems-view="erf"]').click();
  if(process.env.EMS_UI_SCREENSHOTS)
    await chartUser.page.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/request-form.png`,fullPage:true});
  await chartUser.context.close();

  const fresh=await session(employee('ADMIN','NONE'),{signedIn:false});
  await login(fresh.page);
  await assertAdmin(fresh.page);
  await fresh.page.locator('#adminUsersTab').click();
  await fresh.page.getByRole('button',{name:'+ Create User',exact:true}).click();
  await fresh.page.locator('#adminWorkflowRoles input[data-form="ERF"][value="REQUESTOR"]').uncheck();
  await fresh.page.locator('#adminWorkflowRoles input[data-form="ECF"][value="REQUESTOR"]').check();
  for(const [field,value] of [
    ['adminName','ECF Only'],['adminEmail','ecf-only@example.test'],
    ['adminUsername','ecf-only'],['adminPassword','ci-password'],
    ['adminEmployeeId','UI-007'],['adminDepartment','Operations'],
    ['adminLocation','Jakarta'],['adminDivision','Service']
  ]) await fresh.page.locator('#'+field).fill(value);
  await fresh.page.locator('#saveAdminUserBtn').click();
  await fresh.page.locator('#adminUserModal').waitFor({state:'hidden'});
  const savedUser=fresh.writes.find(write=>write.path==='/api/admin/users');
  assert(savedUser,'Admin must save the user.');
  assert.deepEqual(JSON.parse(savedUser.body).workflowRoles,{ERF:[],ECF:['REQUESTOR']},'User details and permissions must save in one request.');
  assert(!fresh.writes.some(write=>write.path==='/api/admin/app-settings'),'No separate settings write for user permissions.');
  await fresh.context.close();

  for(const [role,ecfRole,title,erf,ecf,requests,tasks] of [
    ['REQUESTOR','NONE','Requestor Dashboard',true,false,true,false],
    ['REQUESTOR','REQUESTOR','Requestor Dashboard',true,true,true,false],
    ['REQUESTOR','CHECKER','Requestor & Checker Dashboard',true,false,true,true],
    ['NONE','REQUESTOR','ECF Requestor Dashboard',false,true,true,false],
    ['NONE','CHECKER','Checker Dashboard',false,false,false,true],
    ['NONE','NONE','Dashboard',false,false,false,false],
    ['REVIEWER','REVIEWER','Reviewer Dashboard',false,false,false,true],
    ['APPROVER','APPROVER','Approver Dashboard',false,false,false,true]
  ]){
    const actor=await session(employee(role,ecfRole));
    assert(!await actor.page.locator('#emsAdminNav').isVisible());
    for(let attempt=0;attempt<2;attempt++){
      assert.equal(await actor.page.locator('#roleTitle').innerText(),title);
      assert((await actor.page.locator('#roleTitle').boundingBox()).y <
        (await actor.page.getByText('EMS Overview',{exact:true}).boundingBox()).y,
        'Role title must be above EMS Overview.');
      assert.equal(await actor.page.locator('#emsHome #profile').count(),1);
      assert.equal(await actor.page.locator('#workflowDashboard #profile').count(),0);
      const profile=actor.page.locator('#emsHome #profile');
      assert(await profile.isVisible(),'Employee details belong on Dashboard.');
      assert((await profile.innerText()).includes('UI-001'));
      assert((await profile.innerText()).includes('Operations'));
      assert((await profile.boundingBox()).y <
        (await actor.page.getByText('EMS Overview',{exact:true}).boundingBox()).y,
        'Employee details must precede EMS Overview.');
      assert.equal(await actor.page.locator('#emsTransactionsNav').isVisible(),erf||ecf);
      assert.equal(await actor.page.locator('[data-ems-view="erf"]').isVisible(),erf);
      assert.equal(await actor.page.locator('[data-ems-view="ecf"]').isVisible(),ecf);
      assert.equal(await actor.page.locator('[data-ems-view="requests"]').isVisible(),requests||tasks);
      assert.equal(await actor.page.locator('[data-ems-view="drafts"]').isVisible(),requests);
      assert.equal(await actor.page.locator('[data-ems-view="tasks"]').count(),0);
      assert.equal(await actor.page.locator('[data-ems-view="history"]').isVisible(),requests||tasks);
      await actor.page.waitForFunction(()=>document.querySelector('#emsMetrics').textContent.trim()!=='');
      const metricLabels=await actor.page.locator('#emsMetrics').innerText();
      assert.equal(Boolean(await actor.page.locator('[data-metric-form="ERF"]').count()),role!=='NONE',
        'Dashboard must follow ERF access.');
      assert.equal(Boolean(await actor.page.locator('[data-metric-form="ECF"]').count()),ecfRole!=='NONE',
        'Dashboard must follow ECF access.');
      if(ecf){
        await actor.page.locator('[data-ems-view="ecf"]').click();
        assert(await actor.page.locator('#requestQueueCard').isVisible(),'ECF Requestor needs an ECF queue.');
        assert(await actor.page.locator('#requestForm').isVisible(),'ECF Requestor can create claims.');
      }
      if(tasks){
        await actor.page.locator('[data-ems-view="requests"]').click();
        await actor.page.locator('[data-active-filter="action"]').click();
        await actor.page.locator('#decisionHistoryBody').getByText('ECF-task',{exact:true}).waitFor();
        assert((await actor.page.locator('#decisionHistoryBody').innerText()).includes('ECF-task'));
        assert(!await actor.page.locator('#requestForm').isVisible(),'Work happens in Activity, without a transaction form.');
        assert.equal(await actor.page.locator('#decisionHistoryTitle').innerText(),'Request');
        assert((await actor.page.locator('#decisionHistoryBody .request-purpose').first().innerText()).includes('Second purpose visible'));
        assert.equal(await actor.page.locator('#decisionHistoryBody .request-purpose script').count(),0);
        assert.equal(await actor.page.locator('#decisionHistoryBody .request-purpose .category-badge').first().innerText(),'Travel Expense');
      }
      if(requests||tasks){
        await actor.page.locator('[data-ems-view="history"]').click();
        assert(await actor.page.locator('#decisionHistoryCard').isVisible());
        assert(!await actor.page.locator('#emsTasks').isVisible());
        assert.equal(await actor.page.locator('#emsTasks #decisionHistoryCard').count(),0);
        await actor.page.getByText('ECF-history',{exact:true}).waitFor();
        assert((await actor.page.locator('#decisionHistoryBody .request-purpose').first().innerText()).includes('Travel <script>literal</script>'));
        assert((await actor.page.locator('#decisionHistoryBody .request-purpose').first().innerText()).includes('Second purpose visible'));
        assert.equal(await actor.page.locator('#decisionHistoryBody .request-purpose script').count(),0);
        await actor.page.locator('#decisionHistoryBody').getByRole('button',{name:'Open',exact:true}).click();
        await actor.page.waitForFunction(()=>emsDetail?.id==='history');
        assert.deepEqual(await actor.page.locator('#detailSummary th').allTextContents(),['Requestor','Checker','Reviewer','Approver']);
        assert.deepEqual(await actor.page.locator('#detailSummary td').allTextContents(),['UI Requestor','UI Checker','UI Reviewer','UI Approver']);
        assert(!(await actor.page.locator('#detailSummary').innerText()).includes('001234567890'),
          'Bank details belong in the ECF PDF, not the modal summary.');
        assert((await actor.page.locator('#auditTrail').innerText()).includes('UI Checker · CHECKER'),
          'Old Checker audit entries must display CHECKER without updating stored records.');
        await actor.page.evaluate(()=>closeDetail());
      }
      if(attempt===0){await actor.page.reload();await actor.page.locator('#emsHome').waitFor({state:'visible'})}
    }
    await actor.context.close();
  }

  for(const [role,ecfRole,endpoint] of [['NONE','CHECKER','check'],
    ['REVIEWER','REVIEWER','review'],['APPROVER','APPROVER','approve']]){
    for(const decision of ['APPROVE','REJECT']){
      const actor=await session(employee(role,ecfRole));
      const page=actor.page;
      await page.locator('[data-ems-view="requests"]').click();
      await page.locator('[data-active-filter="action"]').click();
      await page.locator('#decisionHistoryBody').getByText('ECF-task',{exact:true}).waitFor();
      await page.locator('#decisionHistoryBody').getByRole('button',{name:'Open',exact:true}).click();
      await page.waitForFunction(()=>emsDetail?.id==='task');
      await page.locator('#decisionReason').fill('Test reason');
      const button=page.locator(decision==='APPROVE'?'#approveBtn':'#rejectBtn');
      let count=0;
      for(const fail of [true,false]){
        let release;
        const gate=new Promise(resolve=>{release=resolve});
        const url=`${origin}/api/requests/task/${endpoint}`;
        await page.route(url,async route=>{
          count++;
          await gate;
          await route.fulfill({status:fail?500:200,contentType:'application/json',
            body:JSON.stringify(fail?{error:'Test action failure'}:{status:'APPROVED'})});
        });
        await button.click();
        await page.waitForFunction(()=>document.querySelector('[aria-busy="true"].decision-action-loading'));
        assert.equal(await button.getAttribute('aria-busy'),'true');
        assert(await page.locator('#approveBtn').isDisabled());
        assert(await page.locator('#rejectBtn').isDisabled());
        await page.evaluate(value=>sendDecision(value),decision);
        release();
        await page.waitForFunction(()=>!emsChecking && !sigDecisionBusy);
        assert.equal(await button.getAttribute('aria-busy'),null,'Loading must clear after both success and failure.');
        if(fail){
          assert(await page.locator('#detailModal').isVisible());
          assert(!await button.isDisabled(),'Failed actions must be retryable.');
        }else assert(!await page.locator('#detailModal').isVisible());
        await page.unroute(url);
      }
      assert.equal(count,2,'Double clicks must not submit duplicate decisions.');
      await actor.context.close();
    }
  }

  const ownerUser={...employee('APPROVER'),workflow_roles:{ERF:['REQUESTOR','REVIEWER','APPROVER'],ECF:['REQUESTOR','CHECKER','REVIEWER','APPROVER']}};
  const ownerSession=await session(ownerUser);
  for(const view of ['erf','ecf','requests','history']) assert(await ownerSession.page.locator(`[data-ems-view="${view}"]`).isVisible(),`Owner must have ${view} navigation.`);
  await ownerSession.page.locator('[data-ems-view="requests"]').click();
  await ownerSession.page.locator('[data-active-filter="action"]').click();
  await ownerSession.page.locator('#decisionHistoryBody').getByText('ECF-task',{exact:true}).waitFor();
  await ownerSession.page.locator('#decisionHistoryBody').getByRole('button',{name:'Open',exact:true}).click();
  await ownerSession.page.waitForFunction(()=>emsDetail?.id==='task');
  assert.equal(await ownerSession.page.evaluate(()=>currentDecisionRole),'APPROVER','Multi-role account must use the pending stage, not a primary/first role.');
  assert(await ownerSession.page.locator('#approveBtn').isEnabled());
  await ownerSession.context.close();

  // Executive routing is an explicit modal choice for each submission.
  const executive=await session({...ownerUser,workflow_options:{ERF:{review:'SECONDARY',bypass:true},ECF:{review:'SECONDARY',check:'SECONDARY',bypass:true}}});
  const ep=executive.page;
  for(const choice of ['cancel','normal','confirm']){
    await ep.locator('[data-ems-view="erf"]').click();
    if(choice==='cancel')await addPayment(ep,'Executive request');
    if(choice==='confirm')await addPayment(ep,'Explicit bypass');
    const before=executive.writes.filter(w=>w.path==='/api/requests').length;
    await ep.locator('#submitExpenseBtn').click();
    await ep.locator('#executiveChoiceModal').waitFor({state:'visible'});
    assert.equal(await ep.evaluate(()=>document.activeElement.dataset.choice),'normal');
    assert(await ep.locator('#executiveChoiceModal [data-choice="confirm"]').isDisabled());
    assert.equal(executive.writes.filter(w=>w.path==='/api/requests').length,before);
    if(choice==='confirm')await ep.locator('#executiveChoiceReason').fill('Executive direct approval');
    await ep.locator(`#executiveChoiceModal [data-choice="${choice}"]`).click();
    await ep.waitForFunction(()=>!executiveActionBusy);
    if(choice==='cancel')assert.equal(executive.writes.filter(w=>w.path==='/api/requests').length,before);
    else{
      const sent=executive.writes.filter(w=>w.path==='/api/requests').at(-1).body;
      assert(sent.includes(`name="bypass"\r\n\r\n${choice==='confirm'}`));
      if(choice==='confirm')assert(sent.includes('Executive direct approval'));
    }
  }
  // Secondary sees progress, then explicitly takes over before decision controls appear.
  let tookOver=false;
  const plan={reviewers:[{email:'reviewer@example.test',name:'Dimas',label:'Dimas'},{email:'rizal@example.test',name:'Rizal',label:'Rizal'}],
    secondaryReviewers:[{email:ownerUser.email}],secondaryCheckers:[],checker:null,bypass:false,reviewTakenOver:false};
  await ep.route(`${origin}/api/requests/history`,route=>route.fulfill({contentType:'application/json',body:JSON.stringify({
    request:{...row('ERF','PENDING_REVIEW','history'),reviewer_email:tookOver?ownerUser.email:'reviewer@example.test',
      reviewer_name:tookOver?'UI APPROVER':'Dimas/Rizal',workflow_plan:{...plan,reviewTakenOver:tookOver},
      decision_notes:[{actor_role:'CHECKER',actor_name:'Kilat',revision:1,action:'CHECK_APPROVED',created_at:'2026-10-17',reason:'<img src=x> approved note'}]},
    items:[],actions:[],documents:{}})}));
  let takeoverBody;
  await ep.route(`${origin}/api/requests/history/takeover`,route=>{
    takeoverBody=JSON.parse(route.request().postData());tookOver=true;
    return route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,status:'PENDING_REVIEW'})});
  });
  await ep.evaluate(()=>openRequest('history'));
  assert((await ep.locator('#detailSummary').innerText()).includes('Pending review by Dimas/Rizal'));
  assert(!await ep.locator('#decisionPanel').isVisible());
  assert((await ep.locator('#decisionNotes').innerText()).includes('<img src=x> approved note'));
  assert.equal(await ep.locator('#decisionNotes img').count(),0);
  await ep.locator('#takeOverBtn').click();
  assert(!await ep.locator('#executiveChoiceModal [data-choice="normal"]').isVisible());
  await ep.locator('#executiveChoiceReason').fill('Manual assistance');
  await ep.locator('#executiveChoiceModal [data-choice="confirm"]').click();
  await ep.waitForFunction(()=>!executiveActionBusy);
  assert.deepEqual(takeoverBody,{reason:'Manual assistance',revision:1});
  assert(await ep.locator('#decisionPanel').isVisible());
  assert(!await ep.locator('#takeOverBtn').isVisible());
  await executive.context.close();

  for(const stage of ['PENDING_CHECK','PENDING_REVIEW','PENDING_APPROVAL']){
    for(const role of ['REQUESTOR','CHECKER','REVIEWER','APPROVER']){
      const actor=await session(employee(role==='CHECKER'?'NONE':role,role),{initialHistoryStatus:stage});
      await actor.page.locator('[data-ems-view="history"]').click();
      await actor.page.getByText('No matching requests.',{exact:true}).waitFor();
      await actor.page.locator('[data-ems-view="requests"]').click();
      await actor.page.getByText('ECF-history',{exact:true}).waitFor();
      assert.equal(await actor.page.locator('#decisionHistoryTitle').innerText(),'Request');
        assert((await actor.page.locator('#decisionHistoryBody .request-purpose').first().innerText()).includes('Second purpose visible'));
        assert.equal(await actor.page.locator('#decisionHistoryBody .request-purpose script').count(),0);
        assert.equal(await actor.page.locator('#decisionHistoryBody .request-purpose .category-badge').first().innerText(),'Travel Expense');
      assert((await actor.page.locator('#decisionHistoryBody').innerText()).includes('Waiting for: UI Assigned Person'));
      await actor.page.locator('#decisionHistoryBody').getByRole('button',{name:'Open',exact:true}).click();
      await actor.page.waitForFunction(()=>emsDetail?.id==='history');
      const turn={PENDING_CHECK:'CHECKER',PENDING_REVIEW:'REVIEWER',PENDING_APPROVAL:'APPROVER'}[stage];
      assert.equal(await actor.page.locator('#decisionPanel').isVisible(),role===turn,`${role} must only act at ${turn} stage.`);
      await actor.context.close();
    }
  }

  const recallApprover=await session(employee('APPROVER'));
  await recallApprover.page.locator('[data-ems-view="history"]').click();
  const recallButton=recallApprover.page.locator('#decisionHistoryBody').getByRole('button',{name:'Recall',exact:true});
  await recallButton.click();
  assert(await recallApprover.page.locator('#approvalRecallModal').isVisible());
  assert((await recallApprover.page.locator('#approvalRecallDescription').innerText()).includes('Checker'));
  assert(await recallApprover.page.locator('#approvalRecallSubmit').isDisabled());
  await recallApprover.page.locator('#approvalRecallReason').fill('Correct this ECF');
  await recallApprover.page.locator('#approvalRecallSubmit').click();
  await recallApprover.page.locator('#approvalRecallModal').waitFor({state:'hidden'});
  await recallApprover.page.getByText('No matching requests.',{exact:true}).waitFor();
  await recallApprover.page.locator('[data-ems-view="requests"]').click();
  await recallApprover.page.waitForFunction(()=>document.querySelector('#decisionHistoryBody').innerText.includes('RECALLED'));
  assert.equal(await recallButton.count(),0,'Recalled ECF must no longer offer approval recall.');
  assert(recallApprover.writes.some(write=>write.path==='/api/requests/history/recall' &&
    JSON.parse(write.body).reason==='Correct this ECF'));
  await recallApprover.context.close();
  for(const actor of [employee('REQUESTOR'),employee('NONE','CHECKER'),employee('REVIEWER'),
    {...employee('APPROVER'),email:'other-approver@example.test'}]){
    const denied=await session(actor);
    await denied.page.locator('[data-ems-view="history"]').click();
    assert.equal(await denied.page.locator('#decisionHistoryBody').getByRole('button',{name:'Recall',exact:true}).count(),0,
      'Approved ECF recall belongs only to its assigned Approver.');
    await denied.context.close();
  }

  const payer=await session(employee('REVIEWER'));
  const pp=payer.page;
  await pp.locator('[data-ems-view="history"]').click();
  await pp.locator('#decisionHistoryBody .payment-unpaid').waitFor();
  await pp.locator('#decisionHistoryBody').getByRole('button',{name:'Open',exact:true}).click();
  const submitPayment=pp.locator('.payment-confirm [type=submit]');
  await pp.locator('.payment-confirm [name=confirmed]').check();
  assert(await submitPayment.isDisabled());
  await pp.locator('.payment-confirm input[type=file]').setInputFiles({name:'receipt.pdf',mimeType:'application/pdf',buffer:Buffer.from('test')});
  await pp.locator('#detailModal').dispatchEvent('click');
  assert(await submitPayment.isEnabled());
  await submitPayment.click();
  await pp.locator('#decisionHistoryBody .payment-paid').waitFor();
  assert.equal(await pp.locator('#decisionHistoryBody [data-recall-role]').count(),0);
  await payer.context.close();

  const ecfOnly=await session(employee('NONE','REQUESTOR'));
  await ecfOnly.page.locator('[data-ems-view="ecf"]').click();
  const claimOptions=await ecfOnly.page.locator('#categoryMenu button').allTextContents();
  assert(claimOptions.includes('Accommodation') && claimOptions.includes('Meals') && claimOptions.includes('Others'));
  assert(!claimOptions.includes('Cash Deposit'),'ECF must not inherit ERF categories.');
  await addPayment(ecfOnly.page,'Independent ECF',{evidence:true});
  await ecfOnly.page.locator('#paymentBody').getByRole('button',{name:'Edit',exact:true}).click();
  await ecfOnly.page.locator('#categoryButton').click();
  await ecfOnly.page.locator('#categoryMenu [data-value="Others"]').click();
  await ecfOnly.page.locator('#addPaymentBtn').click();
  assert((await ecfOnly.page.locator('#paymentBody').innerText()).includes('Others'));
  let releaseSubmit;
  const submitGate=new Promise(resolve=>{releaseSubmit=resolve});
  await ecfOnly.page.route(`${origin}/api/ecf/claims`,async route=>{
    await submitGate;
    await route.fallback();
  });
  await ecfOnly.page.locator('#submitExpenseBtn').click();
  assert.equal(await ecfOnly.page.locator('#submitExpenseBtn').getAttribute('aria-busy'),'true');
  assert(await ecfOnly.page.locator('#submitExpenseBtn').isDisabled());
  releaseSubmit();
  await ecfOnly.page.waitForFunction(()=>!emsSubmitting && payments.length===0);
  assert.equal(await ecfOnly.page.locator('#submitExpenseBtn').getAttribute('aria-busy'),null);
  assert(ecfOnly.writes.some(write=>write.path==='/api/ecf/claims' &&
    write.body.includes('Independent ECF') && write.body.includes('Others')));
  assert(!ecfOnly.writes.some(write=>write.path==='/api/requests' && write.method==='POST'));
  await ecfOnly.context.close();

  const requestor=await session(employee('REQUESTOR'));
  const page=requestor.page;
  await page.locator('[data-ems-view="erf"]').click();
  assert.equal(await page.locator('#claimDestination').inputValue(),'none');
  await page.locator('#claimDestinationButton').click();
  await page.locator('#claimDestinationMenu [data-value=profile]').click();
  await page.waitForFunction(()=>document.querySelector('#claimAccountSummary').textContent.includes('7890'));
  await addPayment(page,'ERF draft');
  await page.locator('#categoryButton').click();
  await page.locator('#categoryMenu [data-value="Meals"]').click();
  await page.locator('#purpose').fill('Unfinished ERF payment');
  await page.locator('#evidence').setInputFiles({name:'unfinished.pdf',mimeType:'application/pdf',buffer:Buffer.from('UI fixture')});
  await page.locator('[data-ems-view="ecf"]').click();
  assert(!(await page.locator('#paymentBody').innerText()).includes('ERF draft'));
  assert.equal(await page.locator('#purpose').inputValue(),'');
  await page.locator('#emsServiceOrder').fill('SO-DRAFT');
  await addPayment(page,'ECF draft',{evidence:true});
  await page.locator('[data-ems-view="erf"]').click();
  assert((await page.locator('#paymentBody').innerText()).includes('ERF draft'));
  assert(!(await page.locator('#paymentBody').innerText()).includes('ECF draft'));
  assert.equal(await page.locator('#claimDestination').inputValue(),'profile');
  assert.equal(await page.locator('#purpose').inputValue(),'Unfinished ERF payment');
  assert.equal(await page.locator('#category').inputValue(),'Meals');
  assert.deepEqual(await page.locator('#categoryMenu button').allTextContents(),claimOptions);
  assert.equal(await page.locator('#evidence').evaluate(el=>el.files[0]?.name),'unfinished.pdf');
  await page.locator('[data-ems-view="ecf"]').click();
  assert((await page.locator('#paymentBody').innerText()).includes('ECF draft'));
  assert.equal(await page.locator('#emsServiceOrder').inputValue(),'SO-DRAFT');

  await page.locator('[data-ems-view="requests"]').click();
  await page.locator('#decisionHistoryBody').getByRole('button',{name:'Revise',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#emsServiceOrder').value==='SO-ORIGINAL');
  await page.locator('#emsServiceOrder').fill('SO-EDITED');
  await page.locator('[data-ems-view="erf"]').click();
  assert(!await page.locator('#revisionBanner').isVisible(),'ECF revision must not remain active in ERF.');
  await page.locator('#submitExpenseBtn').click();
  await page.waitForFunction(()=>document.querySelector('#submitExpenseBtn').disabled&&document.querySelector('#paymentBody').innerText.includes('No payments'));
  await page.waitForFunction(()=>!emsSubmitting);
  assert(requestor.writes.some(write=>write.path==='/api/requests'&&write.body.includes('ERF draft')));
  assert(!requestor.writes.some(write=>write.path.endsWith('/revise')));
  await page.locator('[data-ems-view="ecf"]').click();
  assert(await page.locator('#revisionBanner').isVisible());
  assert((await page.locator('#requestFormTitle').innerText()).includes('ECF-revision'));
  assert.equal(await page.locator('#emsServiceOrder').inputValue(),'SO-EDITED');
  await page.locator('#submitExpenseBtn').click();
  await page.waitForFunction(()=>document.querySelector('#submitExpenseBtn').disabled&&document.querySelector('#paymentBody').innerText.includes('No payments'));
  await page.waitForFunction(()=>!emsSubmitting);
  assert(requestor.writes.some(write=>write.path==='/api/requests/revision/revise'&&write.body.includes('SO-EDITED')));

  await addPayment(page,'Discard on logout',{evidence:true});
  await page.locator('#userMenuBtn').click();
  await page.locator('#userMenu').getByRole('button',{name:'Logout',exact:true}).click();
  await page.locator('#loginCard').waitFor({state:'visible'});
  await login(page);
  await page.locator('[data-ems-view="ecf"]').click();
  assert(!(await page.locator('#paymentBody').innerText()).includes('Discard on logout'));
  assert.equal(await page.locator('#emsServiceOrder').inputValue(),'');
  await requestor.context.close();
  // Real form controls with a persistent mock API: incomplete editor, evidence,
  // reload, update, submission, and the styled delete confirmation.
  const drafting=await session(employee('REQUESTOR','REQUESTOR'));
  const drafts=new Map();let draftSequence=0,draftSubmissions=0;
  await drafting.page.route(`${origin}/api/drafts**`,async route=>{
    const req=route.request(),url=new URL(req.url()),parts=url.pathname.split('/');
    const id=parts[3],method=req.method();let data={},status=200;
    if(parts[4]==='files'){
      const file=drafts.get(id)?.files.find(f=>f.id===parts[5]);
      return route.fulfill({status:file?200:404,contentType:file?.type||'text/plain',body:file?.bytes||'Missing'});
    }
    if(method==='GET'&&!id)data={drafts:[...drafts.values()].map(d=>({...d,purpose:d.payload.payments[0]?.purpose||d.payload.editor.purpose,total:25000}))};
    else if(method==='GET')data=drafts.get(id);
    else if(method==='DELETE'){drafts.delete(id);data={ok:true}}
    else if(parts[4]==='submit'){
      assert.equal(req.postDataJSON().version,drafts.get(id).version);draftSubmissions++;
      drafts.delete(id);data={requestId:'new',refNo:'ECF-new',status:'PENDING_CHECK'};
    }else{
      const form=await new Response(req.postDataBuffer(),{headers:{'Content-Type':req.headers()['content-type']}}).formData();
      const key=id||`00000000-0000-4000-8000-${String(++draftSequence).padStart(12,'0')}`;
      const files=[];
      for(const [field,file] of form.entries())if(file instanceof File){
        const fileId=`file-${files.length}`;files.push({id:fileId,field,name:file.name,type:file.type,size:file.size,
          url:`/api/drafts/${key}/files/${fileId}`,bytes:Buffer.from(await file.arrayBuffer())});
      }
      const payload=JSON.parse(form.get('draft'));
      data={id:key,formType:payload.formType,version:(drafts.get(key)?.version||0)+1,updatedAt:new Date().toISOString(),payload,files};
      drafts.set(key,data);
    }
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)});
  });
  const dp=drafting.page;
  await dp.locator('[data-ems-view="ecf"]').click();
  await dp.locator('#claimDestinationButton').click();
  await dp.locator('#claimDestinationMenu [data-value=manual]').click();
  await dp.locator('#claimPayee').fill('Draft Payee');
  await dp.locator('#claimBankButton').click();
  await dp.locator('#claimBankMenu [data-value="014"]').click();
  await dp.locator('#claimNumber').fill('000456');
  await dp.locator('#purpose').fill('Unfinished hotel claim');
  await dp.locator('#evidence').setInputFiles({name:'receipt.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 draft')});
  await dp.locator('#saveDraftBtn').click();
  await dp.waitForFunction(()=>emsSavedDraft?.version===1&&!emsDraftBusy);
  assert.equal(drafting.writes.filter(w=>['/api/requests','/api/ecf/claims'].includes(w.path)).length,0);
  await dp.reload();await dp.locator('#emsHome').waitFor({state:'visible'});
  await dp.locator('[data-ems-view="drafts"]').click();
  await dp.locator('#emsDraftRows').getByRole('button',{name:'Continue'}).click();
  await dp.locator('#requestForm').waitFor({state:'visible'});
  await dp.locator('#claimBankButton').waitFor();
  assert.equal(await dp.locator('#claimNumber').inputValue(),'000456');
  assert.equal(await dp.locator('#claimBank').inputValue(),'014');
  assert.equal(await dp.locator('#purpose').inputValue(),'Unfinished hotel claim');
  assert.equal(await dp.locator('#evidence').evaluate(el=>el.files[0].name),'receipt.pdf');
  await dp.evaluate(()=>selectCategory('Accommodation'));
  await dp.locator('#amount').fill('25000');await dp.locator('#addPaymentBtn').click();
  await dp.locator('#saveDraftBtn').click();await dp.waitForFunction(()=>emsSavedDraft?.version===2&&!emsDraftBusy);
  await dp.locator('[data-ems-view="erf"]').click();
  assert.equal(await dp.locator('#paymentBody .evidence-file-link').count(),0,'ECF evidence must not leak into the ERF form.');
  await dp.locator('[data-ems-view="ecf"]').click();
  assert((await dp.locator('#paymentBody').innerText()).includes('Unfinished hotel claim'));
  assert.equal(await dp.locator('#paymentBody .evidence-file-link').count(),1);
  for(const width of [390,320]){
    await dp.setViewportSize({width,height:844});
    await dp.locator('#saveDraftBtn').scrollIntoViewIfNeeded();
    assert(await dp.locator('#saveDraftBtn').evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth}));
    await dp.locator('#submitExpenseBtn').click({trial:true});
  }
  await dp.setViewportSize({width:1440,height:1000});
  await dp.locator('#submitExpenseBtn').click();
  await dp.waitForFunction(()=>!emsSubmitting&&payments.length===0);
  assert.equal(draftSubmissions,1);assert.equal(drafts.size,0);
  assert.equal(await dp.evaluate(()=>emsSavedDraft),null);
  await dp.locator('#purpose').fill('Delete this draft');await dp.locator('#saveDraftBtn').click();
  await dp.waitForFunction(()=>emsSavedDraft&&!emsDraftBusy);
  await dp.locator('[data-ems-view="drafts"]').click();
  await dp.locator('#emsDraftRows').getByRole('button',{name:'Delete',exact:true}).click();
  await dp.locator('#draftDeleteModal').getByRole('button',{name:'Cancel'}).click();
  assert.equal(drafts.size,1);
  await dp.locator('#emsDraftRows').getByRole('button',{name:'Delete',exact:true}).click();
  await dp.locator('#draftDeleteModal').getByRole('button',{name:'Delete',exact:true}).click();
  await dp.getByText('No saved drafts.',{exact:true}).waitFor();
  assert.equal(drafts.size,0);
  await drafting.context.close();
  for(const grant of ['VIEW','MANAGE']){
    const cash=await session({...employee('REQUESTOR'),cash_access:grant});const cp=cash.page;
    await cp.locator('[data-ems-view="cash"]').click();
    await cp.getByText('Current Balance',{exact:true}).waitFor();
    await cp.locator('#cashRows').getByText('Software & Subscription',{exact:true}).waitFor();
    assert.equal(await cp.locator('#cashNew').isVisible(),grant==='MANAGE');
    for(const viewport of [{width:1440,height:1000},{width:390,height:844},{width:320,height:568}]){
      await cp.setViewportSize(viewport);
      assert(await cp.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Cash dashboard must not overflow the viewport.');
      const spacing=await cp.evaluate(()=>{
        const box=id=>document.getElementById(id).getBoundingClientRect();
        return {gap:box('cashPrevious').top-box('cashRows').bottom,
          aligned:Math.abs(box('cashBookButton').bottom-document.querySelector('#cashBookPicker~button:last-child').getBoundingClientRect().bottom)<2};
      });
      assert(spacing.gap>=16,'Cash pagination needs separation from the table.');
      if(viewport.width>=700)assert(spacing.aligned,'Book picker and actions must align.');
      await cp.locator('#cashCategoryButton').click();
      await cp.locator('#cashCategoryMenu [data-value="Software & Subscription"]').click();
      assert.equal(await cp.locator('#cashCategory').inputValue(),'Software & Subscription');
      if(process.env.EMS_UI_SCREENSHOTS&&grant==='MANAGE')await cp.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/cash-${viewport.width}.png`,fullPage:true});
      await cp.getByRole('button',{name:'Log',exact:true}).click();
      await cp.locator('#cashLogRows').getByText('Cash Manager',{exact:true}).waitFor();
      assert.match(await cp.locator('#cashLogRows').innerText(),/19 Nov 2026, 14:00:00 WIB/);
      assert(await cp.locator('#cashLogRows').getByRole('button',{name:'Open Entry'}).isVisible());
      if(process.env.EMS_UI_SCREENSHOTS)await cp.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/cash-log-${viewport.width}.png`});
      await cp.locator('#cashModal [data-close]').click();
      assert.equal(await cp.locator('#cashRows [data-cash-edit]').count(),grant==='MANAGE'?1:0);
      assert.equal(await cp.locator('#cashRows [data-cash-delete]').count(),grant==='MANAGE'?1:0);
      if(grant==='MANAGE'){
        const editButton=cp.locator('#cashRows [data-cash-edit]');
        assert.equal(await editButton.innerText(),'');assert.equal(await editButton.getAttribute('aria-label'),'Edit entry');
        await editButton.click();await cp.locator('#cashEditForm').waitFor();
        await cp.locator('#cashEditForm [name=activity]').fill('Edited activity');
        await cp.locator('#cashModal').dispatchEvent('click');
        assert.equal(await cp.locator('#cashEditForm [name=activity]').inputValue(),'Edited activity');
        await cp.locator('#cashEditCategoryButton').click();
        await cp.locator('#cashEditCategoryMenu [data-value="Cash Deposit"]').click();
        await cp.locator('#cashEditForm [name=outcome]').fill('500.25');
        if(process.env.EMS_UI_SCREENSHOTS)await cp.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/cash-edit-${viewport.width}.png`});
        await cp.locator('#cashEditForm [type=submit]').click();await cp.locator('#cashModal').waitFor({state:'detached'});
        const patched=cash.writes.filter(w=>w.method==='PATCH'&&w.path.includes('/api/cash/entries/')).at(-1);
        assert.equal(JSON.parse(patched.body).category,'Cash Deposit');
        assert.equal(JSON.parse(patched.body).outcome,'500.25');assert.equal(JSON.parse(patched.body).version,1);
        await cp.locator('#cashRows [data-cash-delete]').click();await cp.locator('#cashDeleteForm').waitFor();
        const writesBefore=cash.writes.length;
        await cp.locator('#cashDeleteForm [type=submit]').click();assert.equal(cash.writes.length,writesBefore,'Reason is required before delete.');
        await cp.locator('#cashDeleteForm [name=reason]').fill('Duplicate record');
        if(process.env.EMS_UI_SCREENSHOTS)await cp.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/cash-delete-${viewport.width}.png`});
        await cp.locator('#cashDeleteForm [type=submit]').click();await cp.locator('#cashModal').waitFor({state:'detached'});
        const deleted=cash.writes.filter(w=>w.method==='DELETE').at(-1);assert.equal(JSON.parse(deleted.body).reason,'Duplicate record');
        await cp.locator('#cashNew').click();await cp.locator('#cashEntryForm').waitFor();
        await cp.locator('#cashEntryCategoryButton').click();
        await cp.locator('#cashEntryCategoryMenu [data-value="Software & Subscription"]').click();
        assert.equal(await cp.locator('#cashEntryCategory').inputValue(),'Software & Subscription');
        await cp.locator('#cashEntryForm [name="activity"]').fill('Software receipt');
        await cp.locator('#cashEntryForm [name="outcome"]').fill('1000.25');
        const button=cp.locator('#cashEntryForm [type="submit"]');await button.scrollIntoViewIfNeeded();
        assert(await button.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}),'Save must remain tappable on mobile.');
        if(process.env.EMS_UI_SCREENSHOTS)await cp.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/cash-entry-${viewport.width}.png`});
        await button.click();await cp.locator('#cashModal').waitFor({state:'detached'});
        const sent=JSON.parse(cash.writes.filter(w=>w.path==='/api/cash/entries').at(-1).body);
        assert(sent.id&&sent.category==='Software & Subscription'&&sent.outcome==='1000.25');
      }
    }
    await cp.setViewportSize({width:1440,height:1000});await cp.locator('#cashRows').getByRole('button',{name:'Open',exact:true}).click();
    await cp.locator('#cashModal').waitFor();assert.equal(await cp.locator('#cashModal [data-cash-edit]').count(),grant==='MANAGE'?1:0);
    await cp.locator('#cashModal [data-close]').click();
    await cp.evaluate(()=>logout());assert.equal(await cp.locator('#cashRows').innerText(),'');
    await cash.context.close();
  }
  const cashAdmin=await session(employee('ADMIN'));await cashAdmin.page.locator('[data-ems-view="admin-cash"]').click();
  await cashAdmin.page.getByText('Cash Manager',{exact:true}).waitFor();
  const choose=cashAdmin.page.getByRole('button',{name:'Choose File',exact:true});
  assert(await choose.evaluate(e=>e.classList.contains('file-pick-btn')));
  const chooserPromise=cashAdmin.page.waitForEvent('filechooser');await choose.click();
  await (await chooserPromise).setFiles({name:'cash-source.json',mimeType:'application/json',buffer:Buffer.from('{}')});
  assert.equal(await cashAdmin.page.locator('#cashImportFileInfo').innerText(),'cash-source.json');

  for(const width of [1440,390,320]){
    await cashAdmin.page.setViewportSize({width,height:1000});
    assert(await cashAdmin.page.evaluate(()=>{
      const row=document.querySelector('.cash-access-row');
      const select=row.querySelector('.custom-select-trigger').getBoundingClientRect();
      const save=row.querySelector('[data-cash-grant]').getBoundingClientRect();
      return Math.abs(select.top-save.top)<2&&Math.abs(select.bottom-save.bottom)<2&&document.documentElement.scrollWidth<=innerWidth;
    }),'Cash access selectors and Save buttons must align without overflow.');
    if(process.env.EMS_UI_SCREENSHOTS)await cashAdmin.page.screenshot({path:`${process.env.EMS_UI_SCREENSHOTS}/cash-settings-${width}.png`,fullPage:true});
  }
  assert(await cashAdmin.page.locator('#cashBackupNow').isDisabled());
  await cashAdmin.page.locator('#cashAccess0Button').click();await cashAdmin.page.locator('#cashAccess0Menu [data-value="VIEW"]').click();
  assert.equal(await cashAdmin.page.locator('#cashAccess0').inputValue(),'VIEW');await cashAdmin.context.close();
  assert.deepEqual(errors,[],'Browser must not produce runtime errors or unexpected API calls.');
  console.log('EMS_UI_SMOKE_OK');
}finally{
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
