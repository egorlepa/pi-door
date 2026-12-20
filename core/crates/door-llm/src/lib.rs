pub mod anthropic;
pub mod catalog;
pub mod openai_completions;
pub mod openai_responses;
pub mod transport;
pub mod util;

pub use catalog::{DiscoveredModel, ModelCatalog, ModelPricing, ResolvedModel};
pub use transport::{HttpTransport, HttpTransportConfig};
pub use util::{THINKING_LEVEL_ORDER, clamp_thinking_level, wildcard_match};

#[cfg(test)]
mod tests;
