import sharp from 'sharp';
import {PDFDocument} from 'pdf-lib';

const invalid=message=>{throw Object.assign(new Error(message),{status:400})};

// Validate the bytes instead of trusting a filename or the multipart MIME header.
export async function readPaymentProof(file){
  if(!file?.size)invalid('Upload transfer proof (PDF, PNG or JPG up to 5 MB).');
  const data=file.buffer;
  const type=file.mimetype==='image/jpg'?'image/jpeg':file.mimetype;
  try{
    if(type==='application/pdf'&&data.subarray(0,5).toString()==='%PDF-'){
      const pdf=await PDFDocument.load(data,{throwOnInvalidObject:true});
      if(pdf.getPageCount()>0)return {type,data};
    }
    if(type==='image/png'||type==='image/jpeg'){
      const image=sharp(data,{limitInputPixels:40000000,failOn:'error'});
      if((await image.metadata()).format===type.slice(6)){
        await image.resize(1,1).toBuffer();
        return {type,data};
      }
    }
  }catch{ /* Report the same error for malformed or unreadable files. */ }
  invalid('Upload a readable, unencrypted PDF, PNG or JPG.');
}
