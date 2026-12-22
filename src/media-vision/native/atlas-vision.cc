// Node-API binding to the pinned llama.cpp/mtmd local vision library.
// Called only by a serial worker thread. No transport or subprocess.
#include <node_api.h>
#include "llama.h"
#include "mtmd.h"
#include "mtmd-helper.h"
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
constexpr int MAX_TOKENS=256, CTX=2048, BATCH=256, THREADS=4;
constexpr size_t MAX_BYTES=20*1024*1024;
std::once_flag backend_once;
struct Engine {
    llama_model *model=nullptr;
    mtmd_context *vision=nullptr;
    ~Engine() { if(vision) mtmd_free(vision); if(model) llama_model_free(model); }
};
void check(napi_status status, const char* message) { if(status!=napi_ok) throw std::runtime_error(message); }
std::string str(napi_env env,napi_value value) {
    size_t n=0;check(napi_get_value_string_utf8(env,value,nullptr,0,&n),"Expected string");
    if(n>8192)throw std::runtime_error("Text input too large");
    std::vector<char> buf(n+1);check(napi_get_value_string_utf8(env,value,buf.data(),buf.size(),&n),"String read failed");
    return {buf.data(),n};
}
void finalize(napi_env,void *data,void*) { delete static_cast<Engine*>(data); }
void log_quiet(enum ggml_log_level, const char *, void *) {}
napi_value load(napi_env env,napi_callback_info cb) {
    try {
        size_t argc=2;napi_value args[2];check(napi_get_cb_info(env,cb,&argc,args,nullptr,nullptr),"Cannot get args");
        if(argc!=2) throw std::runtime_error("Expected model and projector paths");
        const auto model_path=str(env,args[0]),projector_path=str(env,args[1]);
        std::call_once(backend_once,[]{llama_backend_init();llama_log_set(log_quiet,nullptr);mtmd_helper_log_set(log_quiet,nullptr);});
        auto engine=std::make_unique<Engine>();auto mp=llama_model_default_params();
        mp.n_gpu_layers=99;
        engine->model=llama_model_load_from_file(model_path.c_str(),mp);
        if(!engine->model)throw std::runtime_error("Local VisionPsy2 GGUF load failed");
        auto vp=mtmd_context_params_default();vp.n_threads=THREADS;vp.use_gpu=true;vp.print_timings=false;vp.image_max_tokens=768;
        engine->vision=mtmd_init_from_file(projector_path.c_str(),engine->model,vp);
        if(!engine->vision||!mtmd_support_vision(engine->vision))throw std::runtime_error("Local VisionPsy2 projector load failed");
        napi_value external;check(napi_create_external(env,engine.get(),finalize,nullptr,&external),"Cannot create model handle");
        engine.release();return external;
    }catch(const std::exception &e){napi_throw_error(env,nullptr,e.what());return nullptr;}
    catch(...){napi_throw_error(env,nullptr,"Native model load failed");return nullptr;}
}
napi_value describe(napi_env env,napi_callback_info cb) {
    try {
        size_t argc=4;napi_value args[4];check(napi_get_cb_info(env,cb,&argc,args,nullptr,nullptr),"Cannot get args");
        if(argc!=4)throw std::runtime_error("Expected model, image bytes, prompt, max tokens");
        Engine *e=nullptr;void *raw=nullptr;size_t size=0;int32_t max_tokens=0;
        check(napi_get_value_external(env,args[0],reinterpret_cast<void**>(&e)),"Invalid model handle");
        check(napi_get_buffer_info(env,args[1],&raw,&size),"Expected image Buffer");
        check(napi_get_value_int32(env,args[3],&max_tokens),"Expected token limit");
        if(!e||!e->vision||!raw||size<4||size>MAX_BYTES||max_tokens<1||max_tokens>MAX_TOKENS)throw std::runtime_error("Image or generation limit invalid");
        const std::string prompt=str(env,args[2]);
        const auto *image=static_cast<const unsigned char*>(raw);
        // Worker has decoded, resized and re-encoded admitted pixels as JPEG.
        if(image[0]!=0xff||image[1]!=0xd8||image[2]!=0xff)throw std::runtime_error("Expected normalized JPEG");
        // Match VisionPsy2's stock non-thinking Qwen chat template.
        // Fixed caller prompt only. Special markers in input could inject turns.
        if(prompt.empty()||prompt.find("<|")!=std::string::npos||prompt.find(mtmd_default_marker())!=std::string::npos)throw std::runtime_error("Invalid prompt");
        std::string full="<|im_start|>user\n"+std::string(mtmd_default_marker())+"\n"+prompt+"<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";
        auto bitmap=mtmd_helper_bitmap_init_from_buf(e->vision,image,size,false,mtmd_helper_init_opt_default());
        std::unique_ptr<mtmd_bitmap,decltype(&mtmd_bitmap_free)> bm(bitmap.bitmap,mtmd_bitmap_free);
        std::unique_ptr<mtmd_helper_video,decltype(&mtmd_helper_video_free)> video(bitmap.video_ctx,mtmd_helper_video_free);
        if(!bm||video)throw std::runtime_error("Local image decode failed");
        std::unique_ptr<mtmd_input_chunks,decltype(&mtmd_input_chunks_free)> chunks(mtmd_input_chunks_init(),mtmd_input_chunks_free);
        if(!chunks)throw std::runtime_error("Cannot allocate image tokens");
        const mtmd_bitmap *bm_ptr=bm.get();
        const auto *vocab=llama_model_get_vocab(e->model);
        mtmd_input_text input{full.data(),full.size(),llama_vocab_get_add_bos(vocab),true};
        if(mtmd_tokenize(e->vision,chunks.get(),&input,&bm_ptr,1)!=0)throw std::runtime_error("Local multimodal tokenization failed");
        if(mtmd_helper_get_n_tokens(chunks.get())+max_tokens>CTX)throw std::runtime_error("Local vision context limit");
        auto cp=llama_context_default_params();cp.n_ctx=CTX;cp.n_batch=BATCH;cp.n_ubatch=BATCH;cp.n_threads=THREADS;cp.n_threads_batch=THREADS;cp.n_seq_max=1;cp.no_perf=true;
        std::unique_ptr<llama_context,decltype(&llama_free)> context(llama_init_from_model(e->model,cp),llama_free);
        if(!context)throw std::runtime_error("Local context init failed");
        llama_pos past=0;
        if(mtmd_helper_eval_chunks(e->vision,context.get(),chunks.get(),0,0,BATCH,true,&past)!=0)throw std::runtime_error("Image evaluation failed");
        std::unique_ptr<llama_sampler,decltype(&llama_sampler_free)> sampler(llama_sampler_init_greedy(),llama_sampler_free);
        std::unique_ptr<llama_batch_ext,decltype(&llama_batch_ext_free)> batch(llama_batch_ext_init(context.get()),llama_batch_ext_free);
        if(!sampler||!batch)throw std::runtime_error("Generation init failed");
        std::string output;
        for(int i=0;i<max_tokens;i++){
            llama_token token=llama_sampler_sample(sampler.get(),context.get(),-1);
            if(llama_vocab_is_eog(vocab,token))break;
            char small[256];int n=llama_token_to_piece(vocab,token,small,sizeof(small),0,false);
            if(n>=0)output.append(small,n);
            else {std::vector<char> buf(-n);n=llama_token_to_piece(vocab,token,buf.data(),buf.size(),0,false);if(n<0)throw std::runtime_error("Token decoding failed");output.append(buf.data(),n);}
            if(i+1==max_tokens)break;
            llama_batch_ext_clear(batch.get());int32_t idx=llama_batch_ext_add_token(batch.get(),0,token);
            if(idx<0||!llama_batch_ext_set_pos(batch.get(),idx,&past)||!llama_batch_ext_set_output_logits(batch.get(),idx,true))throw std::runtime_error("Token batch failed");
            past++;
            if(llama_process(context.get(),LLAMA_PROCESS_TYPE_DECODE,batch.get())!=0)throw std::runtime_error("Local decode failed");
        }
        napi_value result;check(napi_create_string_utf8(env,output.data(),output.size(),&result),"Cannot return output");
        return result;
    }catch(const std::exception &e){napi_throw_error(env,nullptr,e.what());return nullptr;}
    catch(...){napi_throw_error(env,nullptr,"Native image description failed");return nullptr;}
}
napi_value close(napi_env env,napi_callback_info cb){
    size_t argc=1;napi_value args[1];Engine *e=nullptr;
    if(napi_get_cb_info(env,cb,&argc,args,nullptr,nullptr)==napi_ok&&argc==1&&napi_get_value_external(env,args[0],reinterpret_cast<void**>(&e))==napi_ok&&e){
        if(e->vision){mtmd_free(e->vision);e->vision=nullptr;}if(e->model){llama_model_free(e->model);e->model=nullptr;}
    }
    napi_value result;napi_get_undefined(env,&result);return result;
}
napi_value init(napi_env env,napi_value exports) {
    napi_property_descriptor props[]={{"load",nullptr,load,nullptr,nullptr,nullptr,napi_default,nullptr},{"describe",nullptr,describe,nullptr,nullptr,nullptr,napi_default,nullptr},{"close",nullptr,close,nullptr,nullptr,nullptr,napi_default,nullptr}};
    napi_define_properties(env,exports,3,props);return exports;
}
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
