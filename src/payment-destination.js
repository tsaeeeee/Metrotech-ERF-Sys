import {findEcfBankByCode} from './ecf-bank-directory.js';

const fail=message=>{throw Object.assign(new Error(message),{status:400})};

// Drafts can be incomplete. Never trust the bank name, or a profile sent by a client.
export function paymentDestination(value,{draft=false,revision=false,optional=false}={}){
  if(value===undefined)return {mode:revision?'existing':optional?'none':'profile'};
  if(typeof value==='string'){
    try{value=JSON.parse(value)}catch{fail('Invalid payment destination.')}
  }
  const mode=value?.mode;
  if(mode==='profile'||(optional&&mode==='none')||(revision&&mode==='existing'))return {mode};
  if(mode!=='manual')fail('Choose a payment destination.');
  const field=(key,max)=>{
    const v=value[key]??'';
    if(typeof v!=='string'||v.length>max||/[\u0000-\u001f]/.test(v))fail('Invalid payment information.');
    return v.trim();
  };
  const paymentTo=field('paymentTo',160),bankCode=field('bankCode',20),accountNumber=field('accountNumber',80);
  if(bankCode&&!findEcfBankByCode(bankCode))fail('Choose a bank from the list.');
  if(!draft&&(!paymentTo||!bankCode||!accountNumber))fail('Complete the beneficiary, bank and account number.');
  return {mode,paymentTo,bankCode,accountNumber};
}

export async function resolvePaymentAccount(client,email,value,revision=false){
  const destination=paymentDestination(value,{revision});
  if(destination.mode==='existing')return null;
  if(destination.mode==='manual'){
    const bank=findEcfBankByCode(destination.bankCode);
    return {payment_to:destination.paymentTo,bank_name:bank.name,bank_code:bank.code,account_number:destination.accountNumber};
  }
  const profile=(await client.query(
    'select * from employee_payment_profiles where lower(employee_email)=lower($1)',[email]
  )).rows[0];
  if(!profile?.payment_to||!profile?.bank_name||!profile?.bank_code||!profile?.account_number)
    throw Object.assign(new Error('Complete payment information in My Profile first. Or choose another account for this request.'),{status:409});
  return profile;
}

export async function saveErfDestination(client,request,value){
  const {id,revision,requester_email}=request;
  const dest=paymentDestination(value,{revision:revision>1,optional:true});
  if(dest.mode==='none')return;
  if(dest.mode==='existing'){
    await client.query(
      `insert into erf_payment_destinations(request_id,revision,payment_to,bank_name,bank_code,account_number)
       select request_id,revision+1,payment_to,bank_name,bank_code,account_number
       from erf_payment_destinations where request_id=$1 and revision=$2`,[id,revision-1]);
    return;
  }
  const a=await resolvePaymentAccount(client,requester_email,dest);
  await client.query(
    `insert into erf_payment_destinations(request_id,revision,payment_to,bank_name,bank_code,account_number)
     values ($1,$2,$3,$4,$5,$6)`,[id,revision,a.payment_to,a.bank_name,a.bank_code,a.account_number]);
}
